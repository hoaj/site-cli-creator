// `doctor`: facts for a report or a support question. Never fails: every probe degrades to a
// finding. Prints the check command but doesn't run it.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { findChrome, installHint, WEBMCP_CHROME } from "./chrome";
import { osName } from "./envelope";
import { loadSession, newStateDir, stateDir, stateDirMove } from "./session";
import type { Env, Site } from "./site";

export type Exec = (cmd: string[]) => Promise<{ code: number; stdout: string }>;

export const exec: Exec = async (cmd) => {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: 15_000 });
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { code, stdout };
  } catch {
    return { code: -1, stdout: "" };
  }
};

export type DoctorOptions = {
  env?: Env;
  exec?: Exec;
  platform?: string;
  execPath?: string;
  /** True when running as a `bun build --compile` binary. */
  compiled?: boolean;
  exists?: (path: string) => boolean;
  /** The plugin's generated.json; by default found from the binary (bin/ → plugin root) or the source tree. */
  generatedJson?: string;
  /** The user's home dir (tests). */
  home?: string;
  /** The registry holds a WebMCP Operation: Chrome's version is read, to say whether it has WebMCP. */
  webmcp?: boolean;
};

/**
 * Where the plugin's generated.json is: three levels above a compiled binary in
 * skills/<skill>/bin/, or five above this file in skills/<skill>/cli/src/runtime/.
 */
export function generatedJsonPath(compiled: boolean, execPath: string, sourceDir: string = import.meta.dir): string {
  return compiled ? resolve(dirname(execPath), "../../..", "generated.json") : resolve(sourceDir, "../../../../..", "generated.json");
}

/**
 * generated.json's `generatedWith` and `maintainer` (SPEC §5, §13): information only, read at
 * run time so a maintainer handover shows without a new binary. Falls back to site.ts's
 * generatedWith when the file is missing or unreadable.
 */
export function readGenerated(path: string, site: Pick<Site, "generatedWith">, exists: (p: string) => boolean = existsSync) {
  try {
    if (exists(path)) {
      const g = JSON.parse(readFileSync(path, "utf8")) as { generatedWith?: unknown; maintainer?: unknown };
      return {
        generatedWith: typeof g.generatedWith === "string" ? g.generatedWith : site.generatedWith,
        maintainer: typeof g.maintainer === "string" ? g.maintainer : "unknown",
        generated: path,
      };
    }
  } catch {}
  return { generatedWith: site.generatedWith, maintainer: "unknown", generated: `not found (looked at ${path})` };
}

/** Gatekeeper / SmartScreen leftovers on our own binary (SPEC §9). */
export async function binaryFindings(path: string, platform: string, run: Exec, exists: (p: string) => boolean): Promise<string[]> {
  const findings: string[] = [];
  if (platform === "darwin") {
    if ((await run(["xattr", "-p", "com.apple.quarantine", path])).code === 0) {
      findings.push(`quarantined: run xattr -d com.apple.quarantine "${path}"`);
    }
    const sig = await run(["codesign", "-v", path]);
    if (sig.code > 0) findings.push(`invalid signature: run codesign --force --sign - "${path}"`);
  } else if (platform === "win32") {
    let marked = false;
    try {
      marked = exists(`${path}:Zone.Identifier`);
    } catch {}
    if (marked) findings.push(`Zone.Identifier present: run powershell -NoProfile -Command Unblock-File -Path "${path}"`);
  }
  return findings;
}

/**
 * Whether the Chrome at `path` has WebMCP (WEBMCP_CHROME or later), by its version: `--version`, or on Windows (where
 * chrome.exe prints nothing) the file's ProductVersion.
 */
export async function webmcpFinding(path: string, platform: string, run: Exec): Promise<string> {
  const cmd = platform === "win32" ? ["powershell", "-NoProfile", "-Command", `(Get-Item -LiteralPath '${path}').VersionInfo.ProductVersion`] : [path, "--version"];
  const out = await run(cmd);
  const version = out.code === 0 ? /(\d+)\.\d+\.\d+\.\d+/.exec(out.stdout) : null;
  if (!version) return `Chrome's version could not be read; WebMCP Operations need Chrome ${WEBMCP_CHROME} or later`;
  return Number(version[1]) >= WEBMCP_CHROME ? `Chrome ${version[0]} has WebMCP` : `Chrome ${version[0]} has no WebMCP: update Google Chrome to ${WEBMCP_CHROME} or later`;
}

export async function doctor(site: Site, options: DoctorOptions = {}) {
  const env = options.env ?? process.env;
  const probe = options.exec ?? exec;
  const run: Exec = async (cmd) => {
    try {
      return await probe(cmd);
    } catch {
      return { code: -1, stdout: "" };
    }
  };
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const exists = options.exists ?? existsSync;
  const dir = stateDir(site, env, options.home);
  // An older build's ~/.<plugin>/, ~/.<plugin>-<skill>/ or ~/.<plugin>-<plugin>/ that run() does not
  // move: a second one, one without any of STATE_FILES, an unreadable one, a symlink, or one beside the new dir.
  // It is never merged or deleted (SPEC §7). `from`: the one run() tried to move before doctor ran, and could not.
  const { from, leftAlone } = stateDirMove(site, env, options.home);
  const oldStateDir = leftAlone.length ? { oldStateDir: `${leftAlone.join(", ")}: left alone and not used (where an older build kept its state, unless another program owns a folder of that name); ${dir} is used` } : {};
  const notMoved = from ? { stateDirNotMoved: `${from} could not be moved to ${newStateDir(site, env, options.home)} (the note on stderr says why): it is used where it is, and every run tries the move again` } : {};
  const generated = readGenerated(options.generatedJson ?? generatedJsonPath(!!options.compiled, execPath), site, exists);

  const saved = loadSession(dir);

  let chrome: string;
  let webmcp: string | undefined;
  if (!site.needsChrome && site.auth !== "login" && site.transport !== "browser" && !site.bootstrapNeedsChrome && !options.webmcp) chrome = "not needed";
  else {
    const c = findChrome(env, platform, exists);
    chrome = c.path ?? `not found (looked at ${c.checked.join(", ") || "no known path"}). ${installHint(platform)}`;
    if (c.path && options.webmcp) webmcp = await webmcpFinding(c.path, platform, run);
  }

  const ghVersion = await run(["gh", "--version"]);
  const gh: Record<string, unknown> = { installed: ghVersion.code === 0 };
  if (ghVersion.code === 0) {
    gh.version = /gh version (\S+)/.exec(ghVersion.stdout)?.[1] ?? "unknown";
    gh.loggedIn = (await run(["gh", "auth", "status"])).code === 0;
    if (gh.loggedIn) {
      gh.repoAccess = (await run(["gh", "repo", "view", site.repo, "--json", "name"])).code === 0;
      if (!gh.repoAccess) gh.hint = `ask ${site.repo.split("/")[0]} for access to ${site.repo}`;
    } else gh.hint = "run gh auth login (needed only to report problems with the Feedback skill)";
  } else gh.hint = "install GitHub CLI (https://cli.github.com) and run gh auth login (needed only to report problems with the Feedback skill)";

  const findings = options.compiled ? await binaryFindings(execPath, platform, run, exists) : [];

  return {
    plugin: site.plugin,
    skill: site.skill,
    version: site.version,
    generatedWith: generated.generatedWith,
    maintainer: generated.maintainer,
    generated: generated.generated,
    bun: Bun.version,
    os: osName(platform),
    auth: site.auth,
    transport: site.transport ?? "fetch",
    stateDir: dir,
    ...notMoved,
    ...oldStateDir,
    session: saved ? `saved ${saved.savedAt}` : "none",
    chrome,
    ...(webmcp !== undefined && { webmcp }),
    gh,
    binary: { path: execPath, compiled: !!options.compiled, findings },
    check: `${site.skill} check`,
  };
}

/** Whether this code runs inside a compiled binary (Bun's embedded file system). */
export const isCompiled = () => import.meta.path.includes("$bunfs") || import.meta.path.includes("~BUN");
