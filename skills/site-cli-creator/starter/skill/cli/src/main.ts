// Routing: what argv runs. The only file that imports ./site and ./registry; everything else
// is a runtime module driven from here, so tests can run `run()` with a fake site and fetch.
import site from "./site";
import { commands, operations } from "./registry";
import { Client, type Deps } from "./runtime/call";
import { check } from "./runtime/check";
import { findChrome } from "./runtime/chrome";
import { doctor, isCompiled } from "./runtime/doctor";
import { ContractError, EXIT, Failure, emit, note } from "./runtime/envelope";
import { errorName } from "./runtime/fingerprint";
import { expandPath, input, parseArgs, parseFlags, splitGlobals, wantsHelp } from "./runtime/flags";
import { BUILTINS, commandHelp, help, isBuiltin } from "./runtime/help";
import { serveStdio } from "./runtime/mcp";
import { checkSession, mcpServer, mcpTools } from "./runtime/mcp-tools";
import { hashPassword, MIN_PASSWORD_LENGTH, remoteConfig } from "./runtime/remote-config";
import { selftest } from "./runtime/selftest";
import { ensureStateDir, migrateStateDir, newStateDir, stateDir, stateDirMove } from "./runtime/session";
import { siteProblems, siteUrl, type Site } from "./runtime/site";
import { afterWrite, assertOutputSchemas, defaultDeps, failed, ok, runTask, signedIn, type App, type RunResult } from "./runtime/task";

// Where these lived before 0.27.0: a plugin's own code or tests may import them from here.
export { expandPath, parseFlags, splitGlobals, wantsHelp } from "./runtime/flags";
export { checkSession, mcpServer, mcpTools, type McpOptions } from "./runtime/mcp-tools";
export type { App, RunResult } from "./runtime/task";

/**
 * Moves the state dir an older build left in ~/.<plugin>/, ~/.<plugin>-<skill>/ or ~/.<plugin>-<plugin>/
 * to ~/.site-cli-creator/clis/ once (SPEC §7), so the user stays signed in. A move that fails is
 * reported and never stops the command: stateDir() then goes on with the old dir, and the next run
 * tries again.
 */
function moveLegacyStateDir(site: Site, deps: Deps) {
  let from: string | null = null;
  try {
    from = stateDirMove(site, deps.env).from;
    if (!from) return;
    const m = migrateStateDir(site, deps.env);
    if (m.moved) deps.note(`moved the state dir ${m.from} to ${m.to}; the sign-in carries over`);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code ?? errorName(e);
    deps.note(`could not move the state dir ${from} to ${newStateDir(site, deps.env)} (${code}); this run keeps using ${from}, and the next run tries the move again`);
  }
}

export async function run(argv: string[], app: App): Promise<RunResult> {
  const { site } = app;
  let commandName = "main";
  let deps: Deps | undefined;
  let client: Client | undefined;
  try {
    const problems = siteProblems(site, app.operations);
    if (problems.length) throw new ContractError(`site.ts: ${problems.join("; ")}`);
    const { words, flags, account, confirm } = splitGlobals(argv);
    const commandWords = words.slice(0, 2).join(" ");
    deps = defaultDeps(app);
    moveLegacyStateDir(site, deps);
    client = new Client(site, deps, { confirm });
    let builtin = words[0] ?? "help";
    let rest = flags;
    if (words.length === 0 && ["--help", "-h", "--version"].includes(flags[0])) {
      builtin = flags[0] === "--version" ? "version" : "help";
      rest = flags.slice(1);
    }
    // A Task command wins over a built-in of the same first word (`mcp list`): built-ins take no second word.
    if (words.length >= 2 && app.commands.some((c) => c.name === commandWords)) builtin = "";
    // `<command> --help`: that command's entry from help, and nothing runs (no sign-in, no call).
    const asked = commandHelp(site, app.commands, commandWords) ?? commandHelp(site, app.commands, words[0] ?? "");
    if (asked && wantsHelp(asked.flags, rest)) {
      commandName = asked.name;
      return ok(asked);
    }
    // `login` is a built-in only for a skill that signs in; otherwise the word is looked up as a Task.
    if (isBuiltin(builtin) && (builtin !== "login" || site.auth === "login")) {
      commandName = builtin;
      if (words.length > 1) throw input(`unexpected argument "${words[1]}"`);
      const f = parseFlags(BUILTINS[builtin].flags, rest);
      switch (builtin) {
        case "help":
          return ok(help(site, app.commands));
        case "version":
          return ok({ plugin: site.plugin, skill: site.skill, version: site.version });
        case "doctor":
          return ok(await doctor(site, { env: deps.env, exec: app.exec, compiled: isCompiled(), webmcp: app.operations.some((op) => op.webmcp) }));
        case "selftest":
          return ok(await selftest({ url: f.url as string | undefined, chrome: !f["no-chrome"], fetch: deps.fetch, env: deps.env }));
        case "check":
          assertOutputSchemas(app);
          return ok(await check(client, app.operations, { op: f.op as string | undefined, writes: !!f.writes, account }, app.checkWrites));
        case "mcp":
          if (account !== undefined || confirm) throw input("mcp takes no --account or --confirm; account and confirm are arguments of each tool call");
          return await runMcp(app, deps, f);
        case "login":
          return await runLogin(client, f["from-profile"] as string | undefined);
      }
    }

    const command = app.commands.find((c) => c.name === commandWords);
    if (!command) throw input(`unknown command "${words.join(" ") || flags[0]}"; run \`${site.skill} help\``);
    commandName = command.name;
    if (words.length > 2) throw input(`unexpected argument "${words[2]}"`);
    return ok((await runTask(client, command, parseArgs(command, flags), account)).value);
  } catch (e) {
    // A site hook (login's postLogin, check's sign-in or bootstrap) may have sent a write, as a Task may (#200).
    return failed(client ? afterWrite(client, e) : e, site, commandName);
  } finally {
    await deps?.release?.();
  }
}

/** The `mcp` built-in: which server main() starts, or the Owner password's hash. */
async function runMcp(app: App, deps: Deps, f: Record<string, unknown>): Promise<RunResult> {
  if (f["hash-password"]) {
    if (f.http || f.port !== undefined) throw input("--hash-password takes no other flags");
    // The password comes on stdin, so it stays out of the shell's history and the process list.
    const password = (await (app.readStdin ?? (() => Bun.stdin.text()))()).replace(/\r?\n$/, "");
    if (password.length < MIN_PASSWORD_LENGTH) throw input(`the Owner password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    return ok({ OWNER_PASSWORD_HASH: hashPassword(password) });
  }
  if (f.port !== undefined && !f.http) throw input("--port is for remote mode; pass it with --http");
  if (!f.http) return { output: null, code: EXIT.ok, serve: "mcp" };
  const chromeFor =
    app.site.transport === "browser"
      ? `sends its requests from Chrome (transport "browser")`
      : app.site.bootstrapNeedsChrome
        ? "reads what its bootstrap needs from the site's page in Chrome (bootstrapNeedsChrome)"
        : app.operations.some((op) => op.webmcp)
          ? "calls the site's WebMCP tools from Chrome"
          : undefined;
  if (chromeFor && !findChrome(deps.env).path) {
    throw input(`this CLI skill ${chromeFor}, and there is no Chrome here; remote mode needs Chrome in its image`);
  }
  // Remote mode: the host's settings are checked here, so a missing password is one input envelope.
  return { output: null, code: EXIT.ok, serve: "mcp-http", remote: remoteConfig(deps.env, { port: f.port as number | undefined }) };
}

/** The `login` built-in; `profile` is --from-profile as typed. */
async function runLogin(client: Client, profile: string | undefined): Promise<RunResult> {
  const { site } = client;
  if (profile === undefined) {
    const session = await client.signIn(false);
    if (!session) throw new Failure("session", `Sign-in to ${siteUrl(site)} did not complete; run login again and finish signing in in the Chrome window.`);
    return ok(signedIn(client, session));
  }
  // Reuse a sign-in another Chrome profile holds (the Capture's), headless: the user signs in once.
  const session = await client.signIn(true, { fromProfile: expandPath(profile) });
  if (!session) {
    throw new Failure(
      "session",
      `The sign-in in ${profile} did not carry over to ${siteUrl(site)} (none there, expired, or not kept in cookies); run login without --from-profile and sign in in the Chrome window.`,
    );
  }
  return ok(signedIn(client, session, { fromProfile: true }));
}

/**
 * True when `path` is the module Bun started with. Not plain `import.meta.main`: in a Windows
 * binary built through Bun.build's `compile` option it is false, because import.meta.path
 * ("B:\\~BUN\\root\\main") and Bun.main ("B:/~BUN/root/main") differ in their separators, so the
 * binary ran nothing and exited 0 with empty stdout.
 */
export function isEntry(path: string, main: string = Bun.main): boolean {
  const norm = (p: string) => p.replaceAll("\\", "/");
  return norm(path) === norm(main);
}

/**
 * Runs argv and prints its one document, or serves MCP: on stdio until stdin ends (local mode), or
 * over HTTP until the host stops it (remote mode, which prints nothing on stdout; its log is stderr).
 */
export async function main(argv: string[], app: App): Promise<never> {
  const result = await run(argv, app);
  if (result.serve === "mcp") {
    await serveStdio(mcpServer(app));
    process.exit(EXIT.ok);
  }
  if (result.serve === "mcp-http" && result.remote) {
    // Loaded only here, so local mode and every CLI command never load the SDK or Express.
    const { serveHttp } = await import("./runtime/remote");
    const deps = defaultDeps(app);
    let server: Awaited<ReturnType<typeof serveHttp>>;
    try {
      server = await serveHttp({
        ...mcpTools(app, { remote: true }),
        site: app.site,
        config: result.remote,
        dir: ensureStateDir(stateDir(app.site, deps.env)),
        env: deps.env,
        checkSession: (candidate) => checkSession(app, candidate),
        note,
      });
    } catch (e) {
      // A port in use or an unreadable oauth.json is still one envelope on stdout, never a stack trace.
      const { output, code } = failed(e, app.site, "mcp");
      return emit(output, code);
    }
    await new Promise<void>((resolve) => {
      process.once("SIGTERM", resolve);
      process.once("SIGINT", resolve);
    });
    await server.close();
    process.exit(EXIT.ok);
  }
  return emit(result.output, result.code);
}

if (import.meta.main || isEntry(import.meta.path)) {
  await main(process.argv.slice(2), { site, operations, commands });
}
