// What every run shares, on the command line and over MCP: the App it runs, its dependencies, one
// Task (runTask) and what a run that threw prints (failed). Imported by main.ts and mcp-tools.ts.
import { withBrowserHeaders, defaultSources } from "./browser-headers";
import type { Client, Deps } from "./call";
import type { WriteChecker } from "./check";
import type { CallEach, Command, PartialReason } from "./command";
import type { Exec } from "./doctor";
import { ContractError, DryRun, EXIT, Failure, errorEnvelope, note, type FailureDetails, type Surface } from "./envelope";
import { bugFrame, bugKey, errorName, redactStack } from "./fingerprint";
import { pageRequest } from "./chrome-context";
import { chromeLogin } from "./login";
import { neverNext, NeverSent } from "./never";
import type { Operation } from "./operation";
import { assertOutputSchema, checkOutput } from "./output";
import { pickProxy, proxiedFetch } from "./proxy";
import type { RemoteConfig } from "./remote-config";
import type { Session } from "./session";
import type { Fetch, Site } from "./site";
import { browserTransport } from "./transport";
import { webmcpTransport } from "./webmcp";

export type App = {
  site: Site;
  operations: Operation[];
  commands: Command[];
  deps?: Partial<Deps>;
  checkWrites?: WriteChecker;
  exec?: Exec;
  /** All of stdin as text (`mcp --hash-password`); tests pass their own. */
  readStdin?: () => Promise<string>;
};
/**
 * `serve`: the run starts a server instead of printing one document (the `mcp` built-in): local
 * mode over stdio, or remote mode over HTTP with its checked `remote` settings.
 */
export type RunResult = { output: unknown; code: number; serve?: "mcp" | "mcp-http"; remote?: RemoteConfig };

/**
 * How long one plain-fetch request may go unanswered (headers and body) before it fails as a transport error, which
 * send retries and then reports as network (#242). The daily drift check gives `check` 300 s (starter/plugin's
 * drift-check.ts); a read is sent up to 3 times with retryDelays of 0.5 s and 1.5 s between, so a site that never
 * answers costs one Operation 3 × 30 s + 2 s = 92 s, under a third of the limit, with room for a bootstrap request;
 * check.ts's NETWORK_GRACE_MS keeps a skill with many reads inside it too.
 */
export const REQUEST_TIMEOUT_MS = 30_000;

/** `requestTimeoutMs`: tests cut it short. */
export function defaultDeps(app: App, requestTimeoutMs = REQUEST_TIMEOUT_MS): Deps {
  const given = app.deps?.env ?? process.env;
  // SITE_CLI_PROXY (proxy.ts): checked here, before any request, and one entry picked for the whole run. The run's env
  // holds only that entry, so every Chrome the run opens goes through the same proxy as its plain fetch.
  const proxy = pickProxy(given);
  const env = proxy ? { ...given, SITE_CLI_PROXY: proxy.url } : given;
  const proxied = proxy && proxiedFetch(proxy, app.deps?.note ?? note);
  // transport "browser": requests leave from a Chrome tab on the site; release() closes that Chrome.
  const tab = app.site.transport === "browser" && !app.deps?.fetch ? browserTransport(app.site, { env, note: app.deps?.note ?? note }) : undefined;
  // WebMCP Operations: their tools are called from a Chrome of their own, opened on first use; release() closes it too.
  const tools = webmcpTransport(app.site, { env });
  // Every plain-fetch request (the Operations', every hook's ctx.fetch, renew's, selftest's) goes through the picked
  // proxy, if any, and is bounded, keeping its own signal.
  const send: Fetch = proxied ? proxied.fetch : (input, init) => fetch(input, init);
  const bounded: Fetch = (input, init) => {
    const own = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const timeout = AbortSignal.timeout(requestTimeoutMs);
    return send(input, { ...init, signal: own ? AbortSignal.any([own, timeout]) : timeout });
  };
  // Plain fetch sends the user's Chrome's user-agent and an accept-language unless the request names its own (#111).
  const browserLike = withBrowserHeaders(bounded, defaultSources(env));
  return {
    fetch: tab?.fetch ?? browserLike,
    // login.refresh.renew: never through transport "browser"'s Chrome; a test's fake fetch when it gave one.
    plainFetch: app.deps?.fetch ?? browserLike,
    ...(tab && { cookies: (cookie?: string) => tab.cookies(cookie) }), // hooks' ctx.cookies() under transport "browser"
    login: (headless, options) => chromeLogin(app.site, { headless, note, env, fromProfile: options?.fromProfile }),
    pageRequest: (url, match) => pageRequest(app.site, env, url, match),
    webmcp: tools,
    release: async () => {
      await tab?.close();
      await tools.close();
      proxied?.close();
    },
    sleep: (ms) => Bun.sleep(ms),
    retryDelays: [500, 1500],
    note,
    ...app.deps,
    env, // over app.deps' own: the same env, with only the picked SITE_CLI_PROXY entry
  };
}

export const ok = (output: unknown): RunResult => ({ output, code: EXIT.ok });

/**
 * `check` refuses a command whose output schema is broken before it calls any Operation, so
 * add-task and fix catch it while authoring (a bug envelope naming the command).
 */
export function assertOutputSchemas(app: App): void {
  for (const command of app.commands) assertOutputSchema(command);
}

/**
 * Whatever was thrown after a write the site answered with success, or one that got a sign-in page and was not sent
 * again (any value); `failed()` unwraps it and marks the envelope `writeSent`, `writeNotResent` or both (and `writeRan` when that write ran).
 */
class AfterWrite {
  constructor(readonly cause: unknown, readonly marks: Pick<FailureDetails, "writeSent" | "writeNotResent" | "writeRan" | "otherWriteSent" | "otherWriteNotResent">) {}
}

/** A result that passed the command's `output` schema: the MCP surface may send it as structuredContent. */
export class Checked {
  constructor(readonly value: unknown, readonly valid: boolean) {}
}

/**
 * One Task with its parsed args: the CLI and the MCP server both end here. The result is checked
 * against the command's `output` schema, if it has one, and returned as the command gave it. A dry
 * run is thrown by `call` before the command returns, so it is never checked against `output`.
 */
export async function runTask(client: Client, command: Command, args: unknown, account: string | undefined): Promise<Checked> {
  // First of all: no sign-in, account step or request for a command whose output schema is broken.
  assertOutputSchema(command);
  const { site, deps } = client;
  try {
    // In the try: a site hook run here (postLogin, accounts) may already have sent a write (#200).
    if (site.auth === "login") await client.ensureSession();
    const chosen = await client.resolveAccount(account);
    deps.note(`${command.name}: ${command.uses.length ? `uses ${command.uses.map((o) => o.name).join(", ")}` : "no Operations"}`);
    // A refusal the command caught (a fallback) still ends it: the CLI never does that step. So does a write not
    // sent again (#194): the user checks on the site first. It ends with what refuseResend threw (its session failure, or
    // a bug renewing the sign-in there), marked writeNotResent below.
    let usedEach = false;
    let partial: PartialReason | undefined;
    const callEach = (async (op, varsList) => {
      usedEach = true;
      const each = await client.callEach(op, varsList);
      partial ??= each.stopped;
      return each.items;
    }) as CallEach;
    const result = await client.withRefusals(() => command.run(args as never, {
      call: client.call,
      callEach,
      session: { get ids() { return client.peek()?.ids ?? {}; } },
      account: chosen,
      note: deps.note,
    }));
    let value: unknown = result ?? null;
    // An undefined result the schema accepts is fine; otherwise what prints (null) is what is checked.
    const skip = result === undefined && command.output?.safeParse(undefined).success === true;
    if (!skip) checkOutput(site, command, value);
    // After the check, which is of the command's own value (#293). Whether it stopped or not, so a command that cannot
    // carry `partial` is found while it is written.
    if (usedEach) {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new ContractError(`${command.name}: it uses callEach, so it returns an object: the CLI adds partial: { reason } to it when a sign-in wall or rate limit stops callEach part way`);
      }
      if (Object.hasOwn(value, "partial")) throw new ContractError(`${command.name}: partial is the runtime's key (callEach's partial result); name the command's own field otherwise`);
      if (partial) value = { ...value, partial: { reason: partial } };
    }
    return new Checked(value, command.output !== undefined && !skip);
  } catch (e) {
    throw afterWrite(client, e);
  }
}

/**
 * What `client`'s run threw, wrapped in `AfterWrite` when it had sent a write: whatever fails after a write the site answered
 * with success (a later call, the mapping, a bug) must not read as a failed write, nor anything after a write that was not
 * sent again (renewing the sign-in there included) as one that never ran. runTask, and the built-ins whose site hooks may
 * send one (login, check: the CLI and the MCP tools, #200).
 */
export function afterWrite(client: Client, e: unknown): unknown {
  if ((client.writeSent || client.writeNotResent) && !(e instanceof DryRun) && !(e instanceof AfterWrite)) {
    return new AfterWrite(e, { ...(client.writeSent && { writeSent: true }), ...(client.writeNotResent && { writeNotResent: true }), ...(client.writeRan && { writeRan: true }), ...(client.otherWriteSent && { otherWriteSent: true }), ...(client.otherWriteNotResent && { otherWriteNotResent: true }) });
  }
  return e;
}

/** What a run that threw prints: the dry run, the classified Failure's envelope, or a bug. */
export function failed(e: unknown, site: Site, commandName: string, surface: Surface = "cli"): RunResult {
  if (e instanceof DryRun) return ok({ dryRun: true, would: { operation: e.operation, variables: e.variables } });
  const marks = e instanceof AfterWrite ? e.marks : {};
  if (e instanceof AfterWrite) e = e.cause;
  if (e instanceof Failure) return { output: errorEnvelope(new Failure(e.kind, e.message, { ...e.details, ...marks }), site, surface), code: EXIT[e.kind] };
  const stack = e instanceof Error ? e.stack : undefined;
  const what = e instanceof ContractError ? e.message : `${errorName(e)} in ${bugFrame(stack)}`;
  const bug = new Failure("bug", what, {
    fingerprint: bugKey(site, commandName, e),
    stack: redactStack(e),
    ...marks,
    // A Task that tried it: the CLI never does it, for the rule's why (neverNext). check's own refusal is a plain bug in the plugin.
    ...(e instanceof NeverSent && commandName !== "check" && { next: neverNext(e.rule, site, surface) }),
  });
  return { output: errorEnvelope(bug, site, surface), code: EXIT.bug };
}

/** What a finished sign-in prints: the ids' names, never their values. */
export const signedIn = (client: Client, session: Session, extra: { fromProfile?: true } = {}) => ({ loggedIn: true, ...extra, stateDir: client.dir, ids: Object.keys(session.ids) });
