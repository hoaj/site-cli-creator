import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { copyExpected } from "../fixtures/expected/copy";
import { generatorVersion, SKILL_ROOT } from "../tools/lib/paths";
import { PLUGIN_LOCK } from "../tools/lib/plugin-files";
import { unmetRequirements, versionAtLeast, type Gh, type Probe } from "../tools/lib/requirements";
import { applyAuth, applyLayout, copyTemplate, findTokens } from "../tools/lib/template";
import { cleanEnv, runTool, toolPath, type ToolResult } from "./tool";

const NEW = toolPath("new");
const ADD_SKILL = toolPath("add-skill");

/** The secrets a drift-check workflow passes to the check, by name. */
const sessionLines = (workflow: string) => [...workflow.matchAll(/^ +((?:SESSION|ACCOUNT)_\w+: .*)$/gm)].map((m) => m[1]);
const REAL_STARTER = join(SKILL_ROOT, "starter");

let work: string;
let fakeStarter: string;

function write(path: string, content: string | Buffer, mode?: number) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (mode) chmodSync(path, mode);
}

/** A minimal Starter code tree with every kind of placeholder, in contents and paths. */
function makeFakeStarter(root: string) {
  write(join(root, "plugin", "README.md"), "# __PLUGIN__\n\n__DESCRIPTION__\n\nMaintainer: @__MAINTAINER__ (repo __REPO__, owner __OWNER__), generator __GENERATOR_VERSION__.\n");
  write(join(root, "plugin", "package.json"), JSON.stringify({ name: "__PLUGIN__-plugin", private: true }, null, 2));
  write(join(root, "plugin", ".gitignore"), "node_modules/\n");
  write(join(root, "plugin", "scripts", "bump.ts"), 'console.log("__PLUGIN__");\n');
  write(join(root, "plugin", "docs", "__PLUGIN__-notes.md"), "notes for __REPO__\n");
  write(join(root, "plugin", "assets", "logo.bin"), Buffer.from([0, 95, 95, 80, 76, 85, 71, 73, 78, 95, 95, 0]));
  write(join(root, "plugin", "node_modules", "junk", "index.js"), "__PLUGIN__");
  write(
    join(root, "feedback", "SKILL.md"),
    "---\nname: __PLUGIN__-feedback\ndescription: Files issues on __REPO__.\n---\n<!-- version: 9.9.9 -->\n\n# __PLUGIN__ feedback\n",
  );
  write(
    join(root, "deploy", "SKILL.md"),
    "---\nname: __PLUGIN__-deploy\ndescription: Deploys a __PLUGIN__ CLI skill from __REPO__.\n---\n<!-- version: 9.9.9 -->\n\n# __PLUGIN__ deploy\n",
  );
  write(
    join(root, "skill", "SKILL.md"),
    "---\nname: __SKILL__\ndescription: CLI for __ORIGIN__.\n---\n<!-- version: 9.9.9 -->\n\n# __SKILL__\n\n## Commands\n\n<!-- commands:start -->\n<!-- commands:end -->\n",
  );
  write(join(root, "skill", "install.sh"), "#!/usr/bin/env bash\necho __SKILL__ from __REPO__\n", 0o755);
  write(join(root, "skill", "cli", "package.json"), JSON.stringify({ name: "__PLUGIN__-__SKILL__-cli", version: "9.9.9" }, null, 2));
  write(
    join(root, "skill", "cli", "src", "site.ts"),
    'export default {\n  plugin: "__PLUGIN__",\n  skill: "__SKILL__",\n  repo: "__REPO__",\n  version: "9.9.9",\n  generatedWith: "__GENERATOR_VERSION__",\n  origin: "__ORIGIN__",\n  auth: "__AUTH__",\n  needsChrome: false,\n  dailyCheck: true,\n};\n',
  );
  write(join(root, "skill", "cli", "src", "main.ts"), "// __SKILL__ main\n");
  write(join(root, "skill", "cli", "src", "operations", ".gitkeep"), "");
}

const run = (tool: string, args: string[], env: Record<string, string> = {}) => runTool(tool, args, { STARTER_DIR: fakeStarter, ...env });

// --skip-checks: the maintainer requirements are tested on their own below.
const newArgs = (dir: string, extra: string[] = [], checks = false) => [
  "--dir", dir, "--plugin", "shop", "--repo", "acme/shop-plugin", "--description", "Shop & billing, \"quoted\"", "--maintainer", "octo",
  ...(checks ? [] : ["--skip-checks"]), ...extra,
];

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
/** For hooks that run a generator tool in a child process. */
const HOOK_TIMEOUT_MS = 60_000;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "scaffold-test-"));
  fakeStarter = join(work, "starter");
  makeFakeStarter(fakeStarter);
}, HOOK_TIMEOUT_MS); // slow under the full suite's load, as the hooks below
afterAll(() => rmSync(work, { recursive: true, force: true }), HOOK_TIMEOUT_MS);

describe("new.ts", () => {
  test("writes manifests, generated.json, README, the Deploy skill and the Feedback skill", () => {
    const dir = join(work, "plugin-a");
    const r = run(NEW, newArgs(dir, ["--no-labels"]));
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ plugin: "shop", repo: "acme/shop-plugin", version: "0.1.0", labels: "skipped" });
    // `next` works from any directory: it names the tool by its absolute path.
    expect(r.out.next).toStartWith(`bun ${join(SKILL_ROOT, "tools", "add-skill.ts")} --dir ${dir}`);

    const claude = readJson(join(dir, ".claude-plugin/plugin.json"));
    expect(claude).toEqual({
      name: "shop",
      description: 'Shop & billing, "quoted"',
      version: "0.1.0",
      author: { name: "octo" },
      homepage: "https://github.com/acme/shop-plugin",
      repository: "https://github.com/acme/shop-plugin",
      keywords: ["shop"],
      skills: ["./skills/shop-deploy", "./skills/shop-feedback"],
    });
    expect(readJson(join(dir, ".cursor-plugin/plugin.json"))).toEqual(claude);
    expect(readJson(join(dir, ".codex-plugin/plugin.json"))).toEqual({ ...claude, skills: "./skills/" });
    const { homepage: _, ...copilot } = claude;
    expect(readJson(join(dir, ".github/plugin/plugin.json"))).toEqual(copilot);

    // The repo is its own marketplace, named after the plugin, listing it at "./".
    const listing = {
      name: "shop",
      owner: { name: "octo" },
      metadata: { description: 'Shop & billing, "quoted"' },
      plugins: [{ name: "shop", source: "./", description: 'Shop & billing, "quoted"' }],
    };
    for (const f of [".claude-plugin/marketplace.json", ".cursor-plugin/marketplace.json", ".github/plugin/marketplace.json"]) {
      expect(readJson(join(dir, f)), f).toEqual(listing);
      expect(r.out.files).toContain(f);
    }
    expect(readJson(join(dir, ".agents/plugins/marketplace.json"))).toEqual({
      name: "shop",
      interface: { displayName: "shop" },
      plugins: [{ name: "shop", source: { source: "local", path: "./" }, policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity" }],
    });

    expect(readJson(join(dir, "generated.json"))).toEqual({ generatedWith: generatorVersion(), maintainer: "octo", pluginDir: ".", tagPrefix: "v" });
    expect(readFileSync(join(dir, "README.md"), "utf8")).toContain("Maintainer: @octo (repo acme/shop-plugin, owner acme)");
    const feedback = readFileSync(join(dir, "skills/shop-feedback/SKILL.md"), "utf8");
    expect(feedback).toContain("name: shop-feedback");
    expect(feedback).toContain("<!-- version: 0.1.0 -->");
    const deploy = readFileSync(join(dir, "skills/shop-deploy/SKILL.md"), "utf8");
    expect(deploy).toContain("name: shop-deploy");
    expect(deploy).toContain("<!-- version: 0.1.0 -->");
    expect(readFileSync(join(dir, "docs/shop-notes.md"), "utf8")).toBe("notes for acme/shop-plugin\n");
    expect(readFileSync(join(dir, "assets/logo.bin"))).toEqual(readFileSync(join(fakeStarter, "plugin/assets/logo.bin")));
    expect(existsSync(join(dir, "node_modules"))).toBe(false);
    expect(findTokens(dir).filter((t) => !t.file.startsWith("assets/"))).toEqual([]);
  });

  test("refuses a non-empty dir, accepts a fresh clone holding only .git", () => {
    const busy = join(work, "busy");
    write(join(busy, "keep.txt"), "x");
    const r = run(NEW, newArgs(busy, ["--no-labels"]));
    expect(r.code).toBe(1);
    expect(r.out.error.message).toContain("non-empty");
    expect(readFileSync(join(busy, "keep.txt"), "utf8")).toBe("x");

    const clone = join(work, "clone");
    mkdirSync(join(clone, ".git"), { recursive: true });
    expect(run(NEW, newArgs(clone, ["--no-labels"])).code).toBe(0);
  });

  test("validates flags", () => {
    expect(run(NEW, ["--dir", join(work, "x")]).out.error.message).toContain("missing --plugin");
    expect(run(NEW, newArgs(join(work, "x"), ["--no-labels"]).map((a) => (a === "shop" ? "Shop_Plugin" : a))).out.error.message).toContain("kebab-case");
    expect(run(NEW, newArgs(join(work, "x"), ["--no-labels"]).map((a) => (a === "acme/shop-plugin" ? "nope" : a))).out.error.message).toContain("owner/name");
    expect(run(NEW, [...newArgs(join(work, "x")), "--bogus"]).out.error.message).toContain("bogus");
    const unquoted = run(NEW, ["--dir", join(work, "x"), "--plugin", "shop", "--repo", "a/b", "--description", "Shop", "billing", "--maintainer", "m", "--no-labels", "--skip-checks"]);
    expect(unquoted.code).toBe(1);
    expect(unquoted.out.error.message).toContain('unexpected argument "billing"');
    expect(existsSync(join(work, "x"))).toBe(false);
    expect(run(NEW, newArgs(join(work, "x"), ["--no-labels"]), { STARTER_DIR: join(work, "missing") }).out.error.message).toContain("starter/plugin");
  }, 30_000);

  test("creates the six labels with gh (feature, drift, bug, unverified, needs-account, ci-session); a gh failure is an error that keeps the files and says how to retry", () => {
    const bin = join(work, "gh-bin");
    const log = join(work, "gh.log");
    write(join(bin, "gh"), `#!/bin/sh\necho "$@" >> "${log}"\n[ -n "$GH_FAIL" ] && { echo "HTTP 403" >&2; exit 1; }\nexit 0\n`, 0o755);
    const env = { PATH: `${bin}:${process.env.PATH}` };
    const ok = run(NEW, newArgs(join(work, "plugin-labels")), env);
    expect(ok.code).toBe(0);
    expect(ok.out.labels).toEqual({ created: ["feature", "drift", "bug", "unverified", "needs-account", "ci-session"] });
    const calls = readFileSync(log, "utf8").trim().split("\n");
    expect(calls).toHaveLength(6);
    for (const [i, name] of ["feature", "drift", "bug", "unverified", "needs-account", "ci-session"].entries()) {
      expect(calls[i]).toStartWith(`label create ${name} --repo acme/shop-plugin --force`);
    }
    const failed = run(NEW, newArgs(join(work, "plugin-labels-fail")), { ...env, GH_FAIL: "1" });
    expect(failed.code).toBe(1);
    expect(failed.out.error.labels.created).toEqual([]);
    expect(failed.out.error.labels.failed).toContain("HTTP 403");
    expect(failed.out.error.message).toContain("files were written");
    expect(failed.out.error.retry).toHaveLength(6);
    expect(failed.out.error.retry[0]).toStartWith("gh label create feature --repo acme/shop-plugin --force");
    expect(failed.out.error.retry[0]).toContain("--description 'A Task the plugin");
    expect(failed.out.error.next).toContain("add-skill.ts --dir");
    expect(existsSync(join(work, "plugin-labels-fail", "generated.json"))).toBe(true);

    // No gh at all: the plugin is still written; new fails and lists the labels it could not make.
    const noGh = join(work, "no-gh-bin");
    mkdirSync(noGh, { recursive: true });
    const missing = run(NEW, newArgs(join(work, "plugin-no-gh")), { PATH: noGh });
    expect(missing.code).toBe(1);
    expect(missing.out.error.labels.created).toEqual([]);
    expect(missing.out.error.labels.failed).toContain("gh label create feature");
    expect(missing.out.error.retry.map((c: string) => c.split(" ")[3])).toEqual(["feature", "drift", "bug", "unverified", "needs-account", "ci-session"]);
    expect(existsSync(join(work, "plugin-no-gh", "generated.json"))).toBe(true);
  }, 30_000);
});

describe("maintainer requirements (SPEC §13)", () => {
  const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const probe = (over: Partial<Probe> = {}, gh: Record<string, ReturnType<Gh>> = {}): Probe => ({
    bunVersion: "1.4.3",
    platform: "darwin",
    env: {},
    exists: (p) => p === CHROME,
    gh: (args) => gh[args.slice(0, 2).join(" ")] ?? { ok: true, stdout: "true\n", stderr: "" },
    ...over,
  });
  const names = (p: Probe) => unmetRequirements("acme/shop-plugin", p).map((u) => u.requirement);

  test("all met", () => {
    expect(unmetRequirements("acme/shop-plugin", probe())).toEqual([]);
  });

  test("every unmet requirement is listed, not just the first", () => {
    const p = probe({ bunVersion: "1.3.9", exists: () => false }, { "auth status": { ok: false, stdout: "", stderr: "not logged in" } });
    const unmet = unmetRequirements("acme/shop-plugin", p);
    expect(unmet.map((u) => u.requirement)).toEqual(["bun", "chrome", "gh-auth", "repo-admin"]);
    expect(unmet[0]!.message).toContain("1.4.0");
    expect(unmet[2]!.message).toContain("gh auth login");
  });

  test("gh missing, repo missing, no admin", () => {
    expect(names(probe({ gh: () => "missing" }))).toEqual(["gh", "repo-admin"]);
    const missing = unmetRequirements("acme/shop-plugin", probe({}, { "api repos/acme/shop-plugin": { ok: false, stdout: "", stderr: "gh: Not Found (HTTP 404)" } }));
    expect(missing).toHaveLength(1);
    expect(missing[0]!.message).toContain("gh repo create acme/shop-plugin --public");
    expect(names(probe({}, { "api repos/acme/shop-plugin": { ok: true, stdout: "false\n", stderr: "" } }))).toEqual(["repo-admin"]);
  });

  test("versions and Chrome paths", () => {
    expect(versionAtLeast("1.4.0", "1.4.0")).toBe(true);
    expect(versionAtLeast("1.10.0", "1.4.0")).toBe(true);
    expect(versionAtLeast("1.3.12", "1.4.0")).toBe(false);
    expect(versionAtLeast("2.0.0-canary.1", "1.4.0")).toBe(true);
    const chromeMessage = (platform: string, env: Probe["env"]) => unmetRequirements("acme/shop-plugin", probe({ platform, env, exists: () => false }))[0]!.message;
    expect(chromeMessage("linux", {})).toContain("(looked at /opt/google/chrome/chrome)");
    expect(chromeMessage("linux", { SITE_CLI_CHROME: "/x/chrome" })).toContain("(looked at /x/chrome)");
    expect(chromeMessage("win32", { PROGRAMFILES: "C:\\Program Files" })).toContain("(looked at C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe)");
  });

  test("new.ts checks before writing anything and fails with every unmet requirement as JSON", () => {
    const bin = join(work, "req-gh-bin");
    write(
      join(bin, "gh"),
      `#!/bin/sh
case "$1 $2" in
  "auth status") [ -n "$GH_LOGGED_OUT" ] && exit 1; exit 0 ;;
  "api repos/acme/shop-plugin") [ -n "$GH_NO_REPO" ] && { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }; echo "\${GH_ADMIN:-true}"; exit 0 ;;
esac
exit 0
`,
      0o755,
    );
    const chrome = join(work, "fake-chrome");
    write(chrome, "", 0o755);
    const env = { PATH: `${bin}:${process.env.PATH}`, SITE_CLI_CHROME: chrome };

    const dir = join(work, "plugin-checked");
    const ok = run(NEW, newArgs(dir, ["--no-labels"], true), env);
    expect(ok.code).toBe(0);
    expect(existsSync(join(dir, "generated.json"))).toBe(true);

    const blocked = join(work, "plugin-blocked");
    const r = run(NEW, newArgs(blocked, ["--no-labels"], true), { ...env, SITE_CLI_CHROME: join(work, "no-chrome"), GH_NO_REPO: "1" });
    expect(r.code).toBe(1);
    expect(r.out.error.unmet.map((u: { requirement: string }) => u.requirement)).toEqual(["chrome", "repo-admin"]);
    expect(r.out.error.message).toContain("nothing was written");
    expect(r.out.error.message).toContain("gh repo create acme/shop-plugin");
    expect(existsSync(blocked)).toBe(false);

    const loggedOut = run(NEW, newArgs(blocked, ["--no-labels"], true), { ...env, GH_LOGGED_OUT: "1" });
    expect(loggedOut.out.error.unmet.map((u: { requirement: string }) => u.requirement)).toEqual(["gh-auth", "repo-admin"]);
    const notAdmin = run(NEW, newArgs(blocked, ["--no-labels"], true), { ...env, GH_ADMIN: "false" });
    expect(notAdmin.out.error.unmet.map((u: { requirement: string }) => u.requirement)).toEqual(["repo-admin"]);
    expect(existsSync(blocked)).toBe(false);
  }, 30_000);
});

describe("add-skill.ts", () => {
  let plugin: string;
  // Runs new.ts in a child process: under the full suite's load (e2e builds, Chrome) that can take
  // longer than a hook's default 5 s.
  beforeAll(() => {
    plugin = join(work, "plugin-b");
    expect(run(NEW, newArgs(plugin, ["--no-labels"])).code).toBe(0);
  }, HOOK_TIMEOUT_MS);

  test("copies starter/skill, fills placeholders and version pins, lists the skill", () => {
    const r = run(ADD_SKILL, ["--dir", plugin, "--skill", "shop-web", "--origin", "https://www.shop.example/some/page", "--auth", "login", "--daily-check", "on"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ plugin: "shop", skill: "shop-web", origin: "https://www.shop.example", auth: "login", dailyCheck: true, version: "0.1.0" });
    expect(r.out.manifests.sort()).toEqual([".claude-plugin/plugin.json", ".cursor-plugin/plugin.json", ".github/plugin/plugin.json"]);
    expect(r.out.warnings).toBeUndefined();

    const skill = join(plugin, "skills", "shop-web");
    const site = readFileSync(join(skill, "cli/src/site.ts"), "utf8");
    expect(site).toContain('plugin: "shop"');
    expect(site).toContain('skill: "shop-web"');
    expect(site).toContain('repo: "acme/shop-plugin"');
    expect(site).toContain('version: "0.1.0"');
    expect(site).toContain(`generatedWith: "${generatorVersion()}"`);
    expect(site).toContain('origin: "https://www.shop.example"');
    expect(site).toContain('auth: "login"');
    expect(site).toContain("dailyCheck: true,");
    expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toContain("<!-- version: 0.1.0 -->");
    expect(readJson(join(skill, "cli/package.json"))).toEqual({ name: "shop-shop-web-cli", version: "0.1.0" });
    expect(statSync(join(skill, "install.sh")).mode & 0o111).not.toBe(0);
    expect(readFileSync(join(skill, ".gitignore"), "utf8")).toBe("bin/\n");
    expect(existsSync(join(skill, "cli/src/operations/.gitkeep"))).toBe(true);
    expect(findTokens(skill)).toEqual([]);

    expect(readJson(join(plugin, ".claude-plugin/plugin.json")).skills).toEqual(["./skills/shop-deploy", "./skills/shop-feedback", "./skills/shop-web"]);
    expect(readJson(join(plugin, ".github/plugin/plugin.json")).skills).toEqual(["./skills/shop-deploy", "./skills/shop-feedback", "./skills/shop-web"]);
    expect(readJson(join(plugin, ".codex-plugin/plugin.json")).skills).toBe("./skills/");
  });

  test("a plugin at another generator version: the new skill's site.ts names the Starter version it was copied from, as its record does, and warnings say what to do (#286)", () => {
    const generated = join(plugin, "generated.json");
    const before = readFileSync(generated, "utf8");
    const add = (skill: string, host: string) => run(ADD_SKILL, ["--dir", plugin, "--skill", skill, "--origin", `https://${host}.shop.example`, "--auth", "none", "--daily-check", "on"]);
    writeFileSync(generated, JSON.stringify({ generatedWith: "0.0.9", maintainer: "alice" }));
    try {
      const r = add("shop-old", "old");
      expect(r.code).toBe(0);
      expect(readFileSync(join(plugin, "skills/shop-old/cli/src/site.ts"), "utf8")).toContain(`generatedWith: "${generatorVersion()}"`);
      expect(readJson(generated).skills["shop-old"]).toBe(generatorVersion());
      expect(r.out.warnings).toEqual([expect.stringContaining("upgrade")]);
      expect(r.out.warnings[0]).toContain("0.0.9");
      expect(r.out.warnings[0]).toContain(generatorVersion());
      expect(r.out.next).toStartWith(`bun ${join(SKILL_ROOT, "tools", "capture.ts")} --skill-dir `);

      writeFileSync(generated, JSON.stringify({ generatedWith: "99.0.0", maintainer: "alice" }));
      const newer = add("shop-new", "new");
      expect(newer.code).toBe(0);
      expect(newer.out.warnings).toEqual([expect.stringContaining("99.0.0")]);
      expect(newer.out.warnings[0]).toContain("Update the generator");
    } finally {
      writeFileSync(generated, before);
      rmSync(join(plugin, "skills/shop-old"), { recursive: true, force: true });
      rmSync(join(plugin, "skills/shop-new"), { recursive: true, force: true });
    }
  });

  test("--daily-check off keeps the skill out of the daily drift check: site.ts says dailyCheck: false (#110)", () => {
    const off = run(ADD_SKILL, ["--dir", plugin, "--skill", "shop-quiet", "--origin", "https://www.shop.example", "--auth", "none", "--daily-check", "off"]);
    expect(off.code).toBe(0);
    expect(off.out.dailyCheck).toBe(false);
    expect(readFileSync(join(plugin, "skills/shop-quiet/cli/src/site.ts"), "utf8")).toContain("dailyCheck: false,");
  });

  test("--help prints usage and every flag's meaning, exit 0", () => {
    for (const [tool, flags] of [[NEW, ["--dir", "--into", "--plugin", "--repo", "--description", "--maintainer", "--no-labels", "--skip-checks"]], [ADD_SKILL, ["--dir", "--skill", "--origin", "--site", "--auth", "--daily-check", "--from"]]] as const) {
      const r = run(tool, ["--help"]);
      expect(r.code).toBe(0);
      expect(Object.keys(r.out.flags)).toEqual([...flags]);
      for (const meaning of Object.values(r.out.flags) as string[]) expect(meaning.length).toBeGreaterThan(5);
    }
  });

  test("takes the version from the plugin manifest", () => {
    const manifest = join(plugin, ".claude-plugin/plugin.json");
    writeFileSync(manifest, JSON.stringify({ ...readJson(manifest), version: "0.4.2" }));
    expect(run(ADD_SKILL, ["--dir", plugin, "--skill", "shop-api", "--origin", "http://127.0.0.1:8080", "--auth", "none", "--daily-check", "on"]).code).toBe(0);
    const site = readFileSync(join(plugin, "skills/shop-api/cli/src/site.ts"), "utf8");
    expect(site).toContain('version: "0.4.2"');
    expect(site).toContain('origin: "http://127.0.0.1:8080"');
    expect(site).toContain('auth: "none"');
  });

  test("refuses bad input and existing skills", () => {
    const base = ["--dir", plugin, "--origin", "https://www.shop.example", "--auth", "none", "--daily-check", "on"];
    expect(run(ADD_SKILL, [...base, "--skill", "shop-web"]).out.error.message).toContain("already exists");
    expect(run(ADD_SKILL, ["--dir", plugin, "--skill", "x", "--auth", "none", "--daily-check", "on"]).out.error.message).toContain("missing --origin");
    expect(run(ADD_SKILL, [...base, "--skill", "shop-feedback"]).out.error.message).toContain("Feedback skill");
    expect(run(ADD_SKILL, [...base, "--skill", "shop-deploy"]).out.error.message).toContain("Deploy skill");
    expect(run(ADD_SKILL, ["--dir", plugin, "--skill", "x", "--origin", "https://a.example", "--auth", "none", "--daily-check", "maybe"]).out.error.message).toContain("--daily-check must be on or off");
    expect(run(ADD_SKILL, ["--dir", plugin, "--skill", "x", "--origin", "https://a.example", "--auth", "none"]).code).not.toBe(0);
    expect(run(ADD_SKILL, ["--dir", plugin, "--skill", "x", "--origin", "https://a.example", "--auth", "maybe", "--daily-check", "on"]).out.error.message).toContain("login or none");
    expect(run(ADD_SKILL, ["--dir", plugin, "--skill", "x", "--origin", "not a url", "--auth", "none", "--daily-check", "on"]).out.error.message).toContain("--origin");
    expect(run(ADD_SKILL, ["--dir", join(work, "nowhere"), "--skill", "x", "--origin", "https://a.example", "--auth", "none", "--daily-check", "on"]).code).toBe(1);
  }, 30_000);

  test("add-skill waits for another run's lock on the plugin's shared files, and names a lock that stays (#257)", async () => {
    const dir = join(work, "locked");
    expect(run(NEW, newArgs(dir, ["--no-labels"])).code).toBe(0);
    const lock = join(dir, ".site-cli-creator.lock");
    writeFileSync(lock, "");
    const args = (skill: string) => ["--dir", dir, "--skill", skill, "--origin", "https://www.shop.example", "--auth", "none", "--daily-check", "on"];
    const proc = Bun.spawn([process.execPath, ADD_SKILL, ...args("shop-a")], { env: { ...process.env, STARTER_DIR: fakeStarter }, stdout: "pipe", stderr: "pipe" });
    await Bun.sleep(1500);
    expect(readJson(join(dir, ".claude-plugin/plugin.json")).skills).not.toContain("./skills/shop-a");
    expect(readJson(join(dir, "generated.json")).skills?.["shop-a"]).toBeUndefined();
    rmSync(lock);
    expect(await proc.exited).toBe(0);
    expect(readJson(join(dir, ".claude-plugin/plugin.json")).skills).toContain("./skills/shop-a");
    expect(readJson(join(dir, "generated.json")).skills["shop-a"]).toBe(generatorVersion());

    // A lock nobody releases: the run fails and names it, and never removes another run's lock.
    writeFileSync(lock, "");
    const stuck = run(ADD_SKILL, args("shop-b"));
    expect(stuck.code).toBe(1);
    expect(stuck.out.error.message).toContain(lock);
    expect(existsSync(lock)).toBe(true);
    expect(readJson(join(dir, ".claude-plugin/plugin.json")).skills).not.toContain("./skills/shop-b");
    expect(existsSync(join(dir, "skills/shop-b"))).toBe(false);
    rmSync(lock);
  }, 30_000);
});

const realStarterReady = ["plugin/package.json", "feedback/SKILL.md", "deploy/SKILL.md", "skill/SKILL.md", "skill/cli/src/site.ts", "skill/cli/src/main.ts"].every(
  (f) => existsSync(join(REAL_STARTER, f)),
);

describe.skipIf(!realStarterReady)("against the real Starter code", () => {
  test("new + add-skill produce the ARCHITECTURE §3 layout with no placeholders left", () => {
    const dir = join(work, "real");
    const env = { STARTER_DIR: REAL_STARTER };
    const created = run(NEW, newArgs(dir, ["--no-labels"]), env);
    expect(created.code).toBe(0);
    const added = run(ADD_SKILL, ["--dir", dir, "--skill", "shop", "--origin", "https://www.shop.example", "--auth", "login", "--daily-check", "on"], env);
    expect(added.code).toBe(0);
    for (const f of [
      ".claude-plugin/plugin.json",
      ".cursor-plugin/plugin.json",
      ".codex-plugin/plugin.json",
      ".github/plugin/plugin.json",
      ".github/workflows/release.yml",
      ".github/workflows/ci.yml",
      ".github/workflows/drift-check.yml",
      "scripts/drift-check.ts",
      "tests/drift-check.test.ts",
      "package.json",
      "scripts/bump.ts",
      "scripts/version-check.ts",
      "scripts/browser-tests.ts",
      "tests/version-sync.test.ts",
      "tests/skill-frontmatter.test.ts",
      "tests/browser-tests.test.ts",
      "generated.json",
      "README.md",
      ".gitignore",
      "skills/shop-feedback/SKILL.md",
      "skills/shop-deploy/SKILL.md",
      "skills/shop-deploy/hosts/railway.md",
      "skills/shop/SKILL.md",
      "skills/shop/Dockerfile",
      "skills/shop/.dockerignore",
      "skills/shop/install.sh",
      "skills/shop/.gitignore",
      "skills/shop/cli/package.json",
      "skills/shop/cli/tsconfig.json",
      "skills/shop/cli/build.ts",
      "skills/shop/cli/src/main.ts",
      "skills/shop/cli/src/site.ts",
      "skills/shop/cli/src/runtime/operation.ts",
    ]) {
      expect(existsSync(join(dir, f)), f).toBe(true);
    }
    expect(existsSync(join(dir, "skills/shop/railway.json"))).toBe(false);
    // The daily drift check (#110): scheduled, runs the script, and gives drift and bug new.ts's own colours and texts.
    const driftCheck = readFileSync(join(dir, ".github/workflows/drift-check.yml"), "utf8");
    expect(driftCheck).toMatch(/schedule:\n\s+- cron: "17 5 \* \* \*"/);
    expect(driftCheck).toContain("run: xvfb-run -a bun scripts/drift-check.ts --repo \"$GITHUB_REPOSITORY\"");
    const newSource = readFileSync(NEW, "utf8");
    for (const name of ["drift", "bug", "ci-session"]) {
      const label = new RegExp(`\\{ name: "${name}", color: "(\\w+)", description: "([^"]+)" \\}`).exec(newSource);
      if (!label) throw new Error(`new.ts LABELS no longer has { name: "${name}", color, description } on one line: keep the workflow's label line in step with it`);
      expect(driftCheck, name).toContain(`add ${name} ${label[1]} "${label[2]}"`);
    }
    expect(driftCheck).not.toMatch(/gh label create[^\n]*--force/);
    // GitHub holds a run that hands a job every secret for approval, so the check never ran (#184): each login skill's by name.
    expect(driftCheck).not.toMatch(/\$\{\{\s*toJSON\(secrets\)/);
    expect(sessionLines(driftCheck)).toEqual(["ACCOUNT_SHOP_SHOP: ${{ secrets.ACCOUNT_SHOP_SHOP }}", "SESSION_SHOP_SHOP: ${{ secrets.SESSION_SHOP_SHOP }}"]);
    // The proxy the CLI uses (SITE_CLI_PROXY) reaches the check from a repository secret, "" when unset (#245).
    const checkStep = (Bun.YAML.parse(driftCheck) as { jobs: { check: { steps: { name?: string; env?: Record<string, string> }[] } } }).jobs.check.steps.find((s) => s.name === "Check every CLI skill");
    expect(checkStep?.env?.SITE_CLI_PROXY).toBe("${{ secrets.SITE_CLI_PROXY }}");
    expect(readFileSync(join(dir, "README.md"), "utf8")).toContain("gh secret set SESSION_<PLUGIN>_<SKILL> --repo acme/shop-plugin");
    expect(findTokens(dir)).toEqual([]);
    expect(readFileSync(join(dir, "skills/shop/Dockerfile"), "utf8")).toContain("/out/shop");
    const deploy = readFileSync(join(dir, "skills/shop-deploy/SKILL.md"), "utf8");
    expect(deploy).toContain("name: shop-deploy");
    expect(deploy).toMatch(/^---\n[\s\S]*?\n---\n<!-- version: 0\.1\.0 -->\n/);
  });

  test("the plugin's .gitignore keeps add-skill's lock out of a commit (#309)", () => {
    const dir = join(work, "lock-ignored");
    expect(run(NEW, newArgs(dir, ["--no-labels"]), { STARTER_DIR: REAL_STARTER }).code).toBe(0);
    Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
    writeFileSync(join(dir, PLUGIN_LOCK), "");
    expect(Bun.spawnSync(["git", "check-ignore", "-q", PLUGIN_LOCK], { cwd: dir }).exitCode).toBe(0);
  });

  test("add-skill wires a login skill's session into the daily drift check, and says when it cannot (#184)", () => {
    const dir = join(work, "wired");
    const env = { STARTER_DIR: REAL_STARTER };
    const add = (skill: string, auth: string) => run(ADD_SKILL, ["--dir", dir, "--skill", skill, "--origin", "https://www.shop.example", "--auth", auth, "--daily-check", "off"], env);
    const workflow = join(dir, ".github/workflows/drift-check.yml");
    expect(run(NEW, newArgs(dir, ["--no-labels"]), env).code).toBe(0);
    expect(sessionLines(readFileSync(workflow, "utf8"))).toEqual([]);
    // An auth none skill has no secret to pass; a login skill's are there whatever the answer, so turning the check on later works.
    expect(add("open", "none").out.warnings).toBeUndefined();
    expect(sessionLines(readFileSync(workflow, "utf8"))).toEqual([]);
    expect(add("my-bank", "login").out.warnings).toBeUndefined();
    expect(add("atm", "login").code).toBe(0);
    const names = ["ACCOUNT_SHOP_ATM", "ACCOUNT_SHOP_MY_BANK", "SESSION_SHOP_ATM", "SESSION_SHOP_MY_BANK"];
    expect(sessionLines(readFileSync(workflow, "utf8"))).toEqual(names.map((n) => `${n}: \${{ secrets.${n} }}`));
    // A workflow from before 0.30.0, or one the maintainer changed there.
    writeFileSync(workflow, readFileSync(workflow, "utf8").replace(/^ +# CI sessions:.*\n/m, ""));
    const before = readFileSync(workflow, "utf8");
    const late = add("late", "login");
    expect(late.code).toBe(0);
    expect(late.out.warnings).toEqual([expect.stringContaining("SESSION_SHOP_LATE: ${{ secrets.SESSION_SHOP_LATE }}")]);
    expect(readFileSync(workflow, "utf8")).toBe(before);
  });

  test("add-skill writes only what --auth needs: no login block for none, no bootstrap for login, wording to match (#240)", () => {
    const dir = join(work, "auth");
    const env = { STARTER_DIR: REAL_STARTER };
    expect(run(NEW, newArgs(dir, ["--no-labels"]), env).code).toBe(0);
    for (const auth of ["none", "login"]) {
      expect(run(ADD_SKILL, ["--dir", dir, "--skill", auth, "--origin", "https://www.shop.example", "--auth", auth, "--daily-check", "off"], env).code).toBe(0);
    }
    const read = (skill: string, rel: string) => readFileSync(join(dir, "skills", skill, rel), "utf8");
    const description = (skill: string) => (Bun.YAML.parse(/^---\n([\s\S]*?)\n---\n/.exec(read(skill, "SKILL.md"))![1]!) as { description: string }).description;

    const none = read("none", "cli/src/site.ts");
    expect(none).not.toMatch(/^\s*login:/m);
    expect(none).toMatch(/^\s*\/\/ bootstrap: async/m); // only some public APIs need a cookie or token first
    expect(none).toContain("signInWall");
    const noneMd = read("none", "SKILL.md");
    expect(description("none")).not.toContain("their own data");
    expect(description("none")).toContain("public pages");
    expect(noneMd).not.toContain("| 4 | session |");
    expect(noneMd).not.toMatch(/`login`/);
    expect(noneMd).toContain("`sign-in-wall`");

    const login = read("login", "cli/src/site.ts");
    expect(login).toMatch(/^\s*login: \{/m);
    expect(login).not.toContain("bootstrap");
    expect(login).not.toContain("signInWall");
    const loginMd = read("login", "SKILL.md");
    expect(description("login")).toContain("their own data");
    expect(loginMd).toContain("| 4 | session |");
    expect(loginMd).not.toContain("sign-in-wall");
    expect(findTokens(dir)).toEqual([]);
    // Cutting a block leaves valid TypeScript in either auth.
    for (const site of [none, login]) new Bun.Transpiler({ loader: "ts" }).transformSync(site);
  });

  test("parallel add-skill runs on one plugin keep every skill in the manifests, generated.json and drift-check.yml (#257)", async () => {
    const dir = join(work, "parallel");
    expect(run(NEW, newArgs(dir, ["--no-labels"]), { STARTER_DIR: REAL_STARTER }).code).toBe(0);
    const skills = ["p1", "p2", "p3", "p4", "p5", "p6"];
    const procs = skills.map((skill) =>
      Bun.spawn([process.execPath, ADD_SKILL, "--dir", dir, "--skill", skill, "--origin", "https://www.shop.example", "--auth", "login", "--daily-check", "on"], {
        env: { ...process.env, STARTER_DIR: REAL_STARTER },
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    expect(await Promise.all(procs.map((p) => p.exited))).toEqual(skills.map(() => 0));
    for (const m of [".claude-plugin/plugin.json", ".cursor-plugin/plugin.json", ".github/plugin/plugin.json"]) {
      expect(readJson(join(dir, m)).skills, m).toEqual(expect.arrayContaining(skills.map((s) => `./skills/${s}`)));
    }
    expect(Object.keys(readJson(join(dir, "generated.json")).skills)).toEqual(expect.arrayContaining(skills));
    const names = skills.flatMap((s) => [`ACCOUNT_SHOP_${s.toUpperCase()}`, `SESSION_SHOP_${s.toUpperCase()}`]).sort();
    expect(sessionLines(readFileSync(join(dir, ".github/workflows/drift-check.yml"), "utf8"))).toEqual(names.map((n) => `${n}: \${{ secrets.${n} }}`));
  }, 60_000);

  test("--site names the site the user knows in SKILL.md, while site.ts keeps --origin, the service the CLI calls (#262)", () => {
    const dir = join(work, "site-flag");
    const env = { STARTER_DIR: REAL_STARTER };
    expect(run(NEW, newArgs(dir, ["--no-labels"]), env).code).toBe(0);
    const add = (skill: string, args: string[]) => run(ADD_SKILL, ["--dir", dir, "--skill", skill, "--daily-check", "off", ...args], env);
    const read = (skill: string, rel: string) => readFileSync(join(dir, "skills", skill, rel), "utf8");
    for (const auth of ["login", "none"]) {
      const skill = `api-${auth}`;
      expect(add(skill, ["--origin", "https://api.shop.example", "--site", "https://www.shop.example/some/page", "--auth", auth]).code).toBe(0);
      expect(read(skill, "SKILL.md")).toContain("is a CLI for https://www.shop.example;");
      expect(read(skill, "SKILL.md")).not.toContain("api.shop.example");
      expect(read(skill, "cli/src/site.ts")).toContain('origin: "https://api.shop.example"');
    }
    expect(read("api-login", "SKILL.md")).toContain("Anyone else's account on https://www.shop.example.");
    expect(add("plain", ["--origin", "https://www.shop.example", "--auth", "none"]).code).toBe(0);
    expect(read("plain", "SKILL.md")).toContain("is a CLI for https://www.shop.example;");
    expect(add("bad", ["--origin", "https://api.shop.example", "--site", "not a url", "--auth", "none"]).out.error.message).toContain("--site");
    expect(findTokens(dir)).toEqual([]);
  }, 30_000);

  test("add-skill records the site in site.ts and its output: --site, else the origin (#308)", () => {
    const dir = join(work, "site-record");
    const env = { STARTER_DIR: REAL_STARTER };
    expect(run(NEW, newArgs(dir, ["--no-labels"]), env).code).toBe(0);
    const add = (skill: string, args: string[]) => run(ADD_SKILL, ["--dir", dir, "--skill", skill, "--daily-check", "off", ...args], env);
    const site = (skill: string) => readFileSync(join(dir, "skills", skill, "cli/src/site.ts"), "utf8");

    const api = add("api", ["--origin", "https://api.shop.example", "--site", "https://www.shop.example/some/page", "--auth", "none"]);
    expect(api.code, JSON.stringify(api.out)).toBe(0);
    expect(api.out).toMatchObject({ origin: "https://api.shop.example", site: "https://www.shop.example" });
    expect(site("api")).toContain('origin: "https://api.shop.example",');
    expect(site("api")).toContain('site: "https://www.shop.example",');

    const plain = add("plain", ["--origin", "https://www.shop.example", "--auth", "login"]);
    expect(plain.code, JSON.stringify(plain.out)).toBe(0);
    expect(plain.out.site).toBe("https://www.shop.example");
    expect(site("plain")).toContain('site: "https://www.shop.example",');
  }, 30_000);

  test("--from moves a CLI skill built in another plugin: its site code, site.ts set for this plugin, its description, and warnings for what still names the old one (#282)", () => {
    const env = { STARTER_DIR: REAL_STARTER };
    const old = join(work, "move-from");
    expect(run(NEW, ["--dir", old, "--plugin", "oldshop", "--repo", "acme/oldshop-plugin", "--description", "Old shop", "--maintainer", "octo", "--skip-checks", "--no-labels"], env).code).toBe(0);
    expect(run(ADD_SKILL, ["--dir", old, "--skill", "shop", "--origin", "https://api.shop.example", "--site", "https://www.shop.example", "--auth", "login", "--daily-check", "on"], env).code).toBe(0);
    const src = join(old, "skills/shop");
    const siteFiles: Record<string, string> = {
      "captures/list-orders/index.json": '{"operations":[]}\n',
      "cli/src/operations/list-orders.ts": "// the site's Operation\n",
      "cli/src/commands/orders-list.ts": "// the site's command\n",
      "cli/src/lib/ids.ts": "// the site's helper\n",
    };
    for (const [rel, text] of Object.entries(siteFiles)) write(join(src, rel), text);
    write(join(src, "cli/tests/ids.test.ts"), "// the site's own test\n");
    const change = (path: string, from: string | RegExp, to: string) => {
      const before = readFileSync(path, "utf8");
      const after = before.replace(from, () => to);
      expect(after).not.toBe(before);
      writeFileSync(path, after);
    };
    const originLine = 'origin: "https://api.shop.example",';
    const userAgent = 'headers: { "user-agent": "oldshop/0.1 (+https://github.com/acme/oldshop-plugin)" },';
    change(join(src, "cli/src/site.ts"), originLine, `${originLine}\n  ${userAgent}`);
    const description = 'description: "Use when the user wants their orders on the shop. Ask oldshop-feedback for help."';
    change(join(src, "SKILL.md"), /^description: .*$/m, description);
    change(join(src, "SKILL.md"), "<!-- never:start -->", "- Gift cards.\n<!-- never:start -->");
    const pkgPath = join(src, "cli/package.json");
    const pkg = readJson(pkgPath);
    writeFileSync(pkgPath, JSON.stringify({ ...pkg, dependencies: { ...pkg.dependencies, "left-pad": "1.3.0" } }, null, 2));
    const oldGenerated = readJson(join(old, "generated.json"));
    writeFileSync(join(old, "generated.json"), JSON.stringify({ ...oldGenerated, skills: { ...oldGenerated.skills, shop: "99.0.0" } }, null, 2));

    const to = join(work, "move-to");
    expect(run(NEW, newArgs(to, ["--no-labels"]), env).code).toBe(0);
    const move = (args: string[]) => run(ADD_SKILL, ["--dir", to, ...args], env);
    for (const [args, message] of [
      [["--skill", "shop", "--from", src, "--origin", "https://x.example", "--daily-check", "on"], "--from"],
      [["--skill", "shop2", "--from", src, "--daily-check", "on"], "--skill must be"],
      [["--skill", "oldshop-feedback", "--from", join(old, "skills/oldshop-feedback"), "--daily-check", "on"], "cli/src/site.ts"],
    ] as const) {
      const r = move([...args]);
      expect(r.code, message).toBe(1);
      expect(r.out.error.message).toContain(message);
      expect(existsSync(join(to, "skills/shop"))).toBe(false);
    }

    const r = move(["--skill", "shop", "--from", src, "--daily-check", "off"]);
    expect(r.code, JSON.stringify(r.out)).toBe(0);
    expect(r.out).toMatchObject({ plugin: "shop", skill: "shop", origin: "https://api.shop.example", auth: "login", dailyCheck: false, from: src });
    expect(r.out.site).toBe("https://www.shop.example");
    const moved = join(to, "skills/shop");
    for (const [rel, text] of Object.entries(siteFiles)) expect(readFileSync(join(moved, rel), "utf8"), rel).toBe(text);
    expect(existsSync(join(moved, "cli/tests/ids.test.ts"))).toBe(false);
    const site = readFileSync(join(moved, "cli/src/site.ts"), "utf8");
    for (const s of ['plugin: "shop"', 'skill: "shop"', 'repo: "acme/shop-plugin"', 'version: "0.1.0"', `generatedWith: "${generatorVersion()}"`, originLine, 'site: "https://www.shop.example",', "dailyCheck: false,", userAgent]) {
      expect(site).toContain(s);
    }
    const md = readFileSync(join(moved, "SKILL.md"), "utf8");
    for (const s of ["name: shop", description, "- Gift cards.", "is a CLI for https://www.shop.example;", "`shop-feedback`", "<!-- version: 0.1.0 -->"]) {
      expect(md).toContain(s);
    }
    const warns = (...parts: string[]) => expect(r.out.warnings.some((w: string) => parts.every((p) => w.includes(p))), parts.join(" ")).toBe(true);
    warns("skills/shop/cli/src/site.ts", "acme/oldshop-plugin");
    warns("skills/shop/SKILL.md", "oldshop-feedback");
    warns("99.0.0");
    warns("cli/tests/ids.test.ts");
    warns("left-pad");
    expect(readJson(join(to, ".claude-plugin/plugin.json")).skills).toContain("./skills/shop");
    expect(readJson(join(to, "generated.json")).skills.shop).toBe(generatorVersion());
    expect(sessionLines(readFileSync(join(to, ".github/workflows/drift-check.yml"), "utf8"))).toContain("SESSION_SHOP_SHOP: ${{ secrets.SESSION_SHOP_SHOP }}");
    expect(findTokens(moved)).toEqual([]);
    expect(r.out.next).toContain("regen.ts --skill-dir");

    const own = move(["--skill", "shop", "--from", moved, "--daily-check", "on"]);
    expect(own.out.error.message).toContain("this plugin");
  }, 60_000);

  /** A CLI skill in a plugin of its own, ready to change and then move with add-skill --from. */
  const movable = (name: string) => {
    const env = { STARTER_DIR: REAL_STARTER };
    const old = join(work, `${name}-from`);
    const to = join(work, `${name}-to`);
    expect(run(NEW, ["--dir", old, "--plugin", "oldshop", "--repo", "acme/oldshop-plugin", "--description", "Old shop", "--maintainer", "octo", "--skip-checks", "--no-labels"], env).code).toBe(0);
    expect(run(ADD_SKILL, ["--dir", old, "--skill", "shop", "--origin", "https://www.shop.example", "--auth", "login", "--daily-check", "on"], env).code).toBe(0);
    expect(run(NEW, newArgs(to, ["--no-labels"]), env).code).toBe(0);
    const src = join(old, "skills/shop");
    const move = () => {
      const r = run(ADD_SKILL, ["--dir", to, "--skill", "shop", "--from", src, "--daily-check", "off"], env);
      expect(r.code, JSON.stringify(r.out)).toBe(0);
      return (r.out.warnings ?? []) as string[];
    };
    return { src, move };
  };

  test("--from warns of every file under cli/ that it replaced or dropped, not of build output (#282)", () => {
    const { src, move } = movable("move-files");
    write(join(src, "cli/src/types.ts"), "// the site's own types\n");
    const transport = join(src, "cli/src/runtime/transport.ts");
    writeFileSync(transport, `${readFileSync(transport, "utf8")}// a local fix\n`);
    const registry = join(src, "cli/src/registry.ts"); // regen writes it, and the next regen writes it again
    writeFileSync(registry, `${readFileSync(registry, "utf8")}// regen's\n`);
    for (const rel of ["cli/node_modules/dep/index.js", "cli/dist/main.js", "cli/bun.lock", "cli/run.log"]) write(join(src, rel), "built\n");
    const warnings = move();
    expect(warnings.filter((w) => w.startsWith("not carried: "))).toEqual(["not carried: cli/src/types.ts: copy it by hand if the skill needs it"]);
    const differ = warnings.filter((w) => w.includes("differ from this generator's Starter code"));
    expect(differ.length).toBe(1);
    expect(differ[0]).toContain("cli/src/runtime/transport.ts");
    // site.ts is carried, and package.json differs only in the plugin's name.
    for (const rel of ["cli/src/site.ts", "cli/package.json", "cli/src/registry.ts"]) expect(differ[0]).not.toContain(rel);
  }, 60_000);

  test("--from warns of each file outside cli/ that it replaced or dropped (#282)", () => {
    const { src, move } = movable("move-root");
    write(join(src, "references/ordering.md"), "the site's own notes\n");
    const dockerfile = join(src, "Dockerfile");
    writeFileSync(dockerfile, `${readFileSync(dockerfile, "utf8")}# a local fix\n`);
    for (const rel of ["bin/shop", "references/run.log", "references/.DS_Store"]) write(join(src, rel), "built\n");
    const warnings = move();
    expect(warnings.filter((w) => w.startsWith("not carried: "))).toEqual(["not carried: references/ordering.md: copy it by hand if the skill needs it"]);
    const differ = warnings.filter((w) => w.includes("differ from this generator's Starter code"));
    expect(differ.length).toBe(1);
    // install.sh names the old plugin's repo and nothing else differs in it.
    expect(differ[0]).toEndWith(": Dockerfile");
  }, 60_000);

  test("--from warns that a SKILL.md without never markers kept its When NOT to use lines (#282)", () => {
    const { src, move } = movable("move-markers");
    const path = join(src, "SKILL.md");
    const before = readFileSync(path, "utf8");
    const after = before.replace(/<!-- never:(start|end) -->\n/g, "");
    expect(after).not.toBe(before);
    writeFileSync(path, after);
    const warnings = move();
    expect(warnings.filter((w) => w.includes("<!-- never:start -->") && w.includes("## When NOT to use")).length).toBe(1);
  }, 60_000);

  test("--from warns of each ## heading of the old SKILL.md that the new one lacks (#282)", () => {
    const { src, move } = movable("move-headings");
    const path = join(src, "SKILL.md");
    writeFileSync(path, `${readFileSync(path, "utf8")}\n## Ordering rules\n\nAsk first.\n\n\`\`\`sh\n## a comment, not a heading\n\`\`\`\n\n## Store names\n`);
    const warnings = move();
    const lost = warnings.filter((w) => w.includes("## Ordering rules"));
    expect(lost.length).toBe(1);
    expect(lost[0]).toContain("## Store names");
    for (const kept of ["## Commands", "## When it fails", "a comment"]) expect(lost[0]).not.toContain(kept);
    expect(warnings.some((w) => w.includes("never:start"))).toBe(false);
  }, 60_000);

  test("--from writes a site line below origin for a skill made before site.ts had one, from the site its SKILL.md names (#308)", () => {
    const { src, move } = movable("move-site");
    const sitePath = join(src, "cli/src/site.ts");
    writeFileSync(sitePath, readFileSync(sitePath, "utf8").replace(/^ *site: .*\n/m, ""));
    const mdPath = join(src, "SKILL.md");
    const before = readFileSync(mdPath, "utf8");
    const after = before.replace("is a CLI for https://www.shop.example;", "is a CLI for https://shop.example;");
    expect(after).not.toBe(before);
    writeFileSync(mdPath, after);
    move();
    const moved = join(work, "move-site-to", "skills/shop");
    expect(readFileSync(join(moved, "cli/src/site.ts"), "utf8")).toContain('origin: "https://www.shop.example",\n  site: "https://shop.example",');
    expect(readFileSync(join(moved, "SKILL.md"), "utf8")).toContain("is a CLI for https://shop.example;");
  }, 60_000);

  test("--from does not read a nested site key in the site code as the site (#308)", () => {
    const { src, move } = movable("move-nested");
    const sitePath = join(src, "cli/src/site.ts");
    const source = readFileSync(sitePath, "utf8").replace(/^ *site: .*\n/m, "");
    const nested = source.replace(/^ *needsChrome: .*\n/m, (line) => `${line}  labels: {\n    site: "main",\n  },\n`);
    expect(nested).not.toBe(source);
    writeFileSync(sitePath, nested);
    move();
    const moved = join(work, "move-nested-to", "skills/shop");
    const written = readFileSync(join(moved, "cli/src/site.ts"), "utf8");
    expect(written).toContain('origin: "https://www.shop.example",\n  site: "https://www.shop.example",');
    expect(written).toContain('    site: "main",');
    expect(readFileSync(join(moved, "SKILL.md"), "utf8")).toContain("is a CLI for https://www.shop.example;");
  }, 60_000);

  test("--from names what still lists the skill in the old plugin, writing nothing there (#310)", () => {
    const { src, move } = movable("move-old");
    const old = dirname(dirname(src));
    const rels = [".claude-plugin/plugin.json", ".cursor-plugin/plugin.json", ".codex-plugin/plugin.json", ".github/plugin/plugin.json", "generated.json", ".github/workflows/drift-check.yml"];
    const texts = () => rels.map((rel) => readFileSync(join(old, rel), "utf8"));
    const before = texts();
    const found = move().filter((w) => w.startsWith("the skill is still in the old plugin"));
    expect(found.length).toBe(1);
    for (const part of [
      "delete skills/shop/",
      "rm -rf skills/shop",
      'remove "./skills/shop" from .claude-plugin/plugin.json, .cursor-plugin/plugin.json, .github/plugin/plugin.json',
      "remove skills.shop from generated.json",
      "ACCOUNT_OLDSHOP_SHOP and SESSION_OLDSHOP_SHOP",
      "gh secret delete <name> --repo acme/oldshop-plugin",
      "acme/shop-plugin",
      "bun run bump major",
    ]) {
      expect(found[0]).toContain(part);
    }
    expect(found[0]).not.toContain(".codex-plugin");
    expect(texts()).toEqual(before);
    expect(existsSync(src)).toBe(true);
  }, 60_000);

  test("--from reads the old plugin's names as whole names, not inside this plugin's (#282)", () => {
    const { src, move } = movable("move-names");
    const manifest = join(dirname(dirname(src)), ".claude-plugin/plugin.json");
    // The old repo's name starts this plugin's (acme/shop-plugin), and this plugin's Feedback skill ends another name.
    writeFileSync(manifest, JSON.stringify({ ...readJson(manifest), repository: "https://github.com/acme/shop" }));
    write(join(src, "cli/src/lib/names.ts"), "// https://github.com/acme/shop-plugin and myoldshop-feedback\n");
    write(join(src, "cli/src/lib/old.ts"), "// https://github.com/acme/shop.git\n");
    const named = move().filter((w) => w.includes("still names the old plugin"));
    expect(named.length, named.join("\n")).toBe(1);
    expect(named[0]).toContain("cli/src/lib/old.ts");
  }, 60_000);

  test("the generated skill's runtime tests pass once the placeholders are filled", () => {
    const cli = join(work, "real", "skills", "shop", "cli");
    symlinkSync(join(SKILL_ROOT, "..", "..", "node_modules"), join(cli, "node_modules"));
    const proc = Bun.spawnSync([process.execPath, "test", "tests/main.test.ts", "tests/site.test.ts"], { cwd: cli, stdout: "pipe", stderr: "pipe" });
    const out = proc.stderr.toString().replace(/\x1b\[[0-9;]*m/g, "");
    expect(out).toContain(" 0 fail");
    expect(out).toMatch(/ 2 skip/); // the unfilled-site.ts cases skip themselves in a generated plugin
    expect(proc.exitCode).toBe(0);
  }, 60_000);

  test("the generated plugin's version-sync test passes", () => {
    const dir = join(work, "real");
    const proc = Bun.spawnSync([process.execPath, "test", "tests/version-sync.test.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    expect(proc.stderr.toString()).toContain(" 0 fail");
    expect(proc.exitCode).toBe(0);
  });

  // A generated plugin's own CI runs `bun test` at the plugin root. Its Starter tests must hold
  // for any generator version and any generated.json, not only the ones the generator had when
  // the test was written (cold read of 0.2.0: doctor.test.ts expected generatedWith "0.1.0").
  test("a generated plugin's full bun test passes at the plugin root and in each skill's cli (both auth modes)", () => {
    const dir = join(work, "full");
    const env = { STARTER_DIR: REAL_STARTER };
    expect(run(NEW, newArgs(dir, ["--no-labels"]), env).code).toBe(0);
    // The generator's own run already drives Chrome through the Starter's browser tests, so the nested
    // suites skip them. With SITE_CLI_FULL_GENERATED=1 (the generator's CI sets it on every run) they run too,
    // as in the plugin's CI: scripts/browser-tests.ts, once for the runtime both skills have. cleanEnv() strips SITE_CLI_*.
    const full = process.env.SITE_CLI_FULL_GENERATED === "1";
    const sh = (cmd: string[], cwd: string, extra: Record<string, string> = {}) => {
      const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...cleanEnv(), ...extra } });
      return { code: p.exitCode, out: (p.stdout.toString() + p.stderr.toString()).replace(/\x1b\[[0-9;]*m/g, "") };
    };
    for (const auth of ["none", "login"] as const) {
      const skill = `shop-${auth}`;
      const origin = "http://127.0.0.1:9";
      expect(run(ADD_SKILL, ["--dir", dir, "--skill", skill, "--origin", origin, "--auth", auth, "--daily-check", "on"], env).code).toBe(0);
      const cli = join(dir, "skills", skill, "cli");
      copyExpected(auth, join(cli, "src"), { plugin: "shop", skill, repo: "acme/shop-plugin", generatorVersion: generatorVersion(), origin });
      const install = sh([process.execPath, "install"], cli);
      expect(install.code, install.out).toBe(0);
      const regen = run(toolPath("regen"), ["--skill-dir", join(dir, "skills", skill)], env);
      expect(regen.code, JSON.stringify(regen.out)).toBe(0);
    }
    const install = sh([process.execPath, "install"], dir);
    expect(install.code, install.out).toBe(0);
    // The root run covers every skill's tests; one file in one cli proves they also resolve from there.
    const passes = (cwd: string, only: string[], extra?: Record<string, string>) => {
      const tested = sh([process.execPath, "test", "--parallel=3", ...only], cwd, extra);
      // The summary lines only: under CI, bun also prints every passing test's name ("a non-JSON 200 fails …").
      const failed = tested.out.split("\n").filter((line) => /^\(fail\)|^error:|^Expected|^Received|^\s+at /.test(line)).join("\n");
      expect(tested.out, `${cwd}\n${failed}`).toMatch(/^ 0 fail$/m);
      expect(tested.out, cwd).not.toMatch(/^ [1-9]\d* fail$/m);
      expect(tested.code, `${cwd}\n${tested.out}`).toBe(0);
      return tested.out;
    };
    const cli = join(dir, "skills", "shop-login", "cli");
    const noChrome = { SITE_CLI_SKIP_BROWSER: "1" };
    passes(dir, [], noChrome);
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).scripts.test).toBe("SITE_CLI_SKIP_BROWSER=1 bun test --parallel=3");
    passes(cli, ["tests/site.test.ts"], noChrome);
    if (full) {
      const git = (...args: string[]) => {
        const done = sh(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], dir);
        expect(done.code, done.out).toBe(0);
      };
      git("init", "-q", "-b", "main");
      git("add", "-A");
      git("commit", "-q", "-m", "plugin");
      const script = (base: string) => sh([process.execPath, "scripts/browser-tests.ts", base, ".github/workflows/ci.yml"], dir);
      const first = script("0".repeat(40)); // the first push to main
      expect(first.code, first.out).toBe(0);
      expect(first.out.match(/^browser-tests: .*$/gm)).toEqual(["browser-tests: shop-login: tests/browser.test.ts tests/transport.test.ts"]);
      expect(first.out).toMatch(/^ [1-9]\d* pass$/m);
      expect(first.out).not.toMatch(/^ [1-9]\d* skip$/m); // both files skip every test without Chrome
      const second = script("main");
      expect([second.code, second.out.trim()]).toEqual([0, "browser-tests: main has every version of the runtime, none to run"]);
    }
  }, 900_000);
});

// A plugin added to a repo that holds several plugins and one marketplace: the
// plugin in plugins/<plugin>/, its workflows at the repo root, tags and labels named after it.
describe.skipIf(!realStarterReady)("new.ts --into a shared marketplace repo", () => {
  const env = { STARTER_DIR: REAL_STARTER };
  const MARKETS = [".claude-plugin/marketplace.json", ".cursor-plugin/marketplace.json", ".github/plugin/marketplace.json"];
  // Hand-formatted, as a maintainer writes it: new.ts must keep the formatting and the other entries.
  const market = `{
  "name": "acme",
  "owner": { "name": "Acme", "url": "https://github.com/acme" },
  "metadata": { "description": "Acme's plugins", "version": "1.0.0" },
  "plugins": [
    {
      "name": "other",
      "source": "./plugins/other",
      "description": "Another plugin.",
      "category": "shopping"
    }
  ]
}
`;
  const otherCi = "name: other-ci\non:\n  push:\n    branches: [main]\njobs: {}\n";

  function monorepo(name: string, markets = MARKETS): string {
    const root = join(work, name);
    for (const m of markets) write(join(root, m), market);
    write(join(root, "plugins/other/.claude-plugin/plugin.json"), JSON.stringify({ name: "other", version: "1.2.3" }));
    write(join(root, ".github/workflows/other-ci.yml"), otherCi);
    mkdirSync(join(root, ".git"), { recursive: true });
    return root;
  }
  const intoArgs = (root: string, extra: string[] = []) => [
    "--into", root, "--plugin", "shop", "--repo", "acme/plugins", "--description", "Shop things.", "--maintainer", "octo", "--skip-checks", ...extra,
  ];

  let root: string;
  let created: ToolResult;
  beforeAll(() => {
    root = monorepo("mono");
    created = run(NEW, intoArgs(root, ["--no-labels"]), env);
  }, HOOK_TIMEOUT_MS);

  test("writes the plugin to plugins/<plugin> with no marketplace of its own, and records the layout in generated.json", () => {
    expect(created.code, JSON.stringify(created.out)).toBe(0);
    const dir = join(root, "plugins/shop");
    expect(created.out).toMatchObject({ dir, root, plugin: "shop", repo: "acme/plugins", version: "0.1.0", tagPrefix: "shop-v" });
    expect(created.out.next).toStartWith(`bun ${join(SKILL_ROOT, "tools", "add-skill.ts")} --dir ${dir}`);
    for (const f of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json", "package.json", "scripts/bump.ts", "scripts/fixed-in.ts", "tests/version-sync.test.ts", "README.md", "skills/shop-feedback/SKILL.md", "skills/shop-deploy/SKILL.md"]) {
      expect(existsSync(join(dir, f)), f).toBe(true);
    }
    for (const f of [...MARKETS, ".agents/plugins/marketplace.json", ".github/workflows"]) expect(existsSync(join(dir, f)), f).toBe(false);
    expect(readJson(join(dir, "generated.json"))).toEqual({ generatedWith: generatorVersion(), maintainer: "octo", pluginDir: "plugins/shop", tagPrefix: "shop-v" });
    const claude = readJson(join(dir, ".claude-plugin/plugin.json"));
    expect(claude.homepage).toBe("https://github.com/acme/plugins/tree/main/plugins/shop");
    expect(claude.repository).toBe("https://github.com/acme/plugins");
    expect(created.out.files).toContain(".github/workflows/shop-ci.yml");
    expect(created.out.files).toContain("plugins/shop/generated.json");
    // A shared repo keeps its own schedule: no daily check of the plugin's own (#110).
    for (const f of [".github/workflows/shop-drift-check.yml", "plugins/shop/scripts/drift-check.ts", "plugins/shop/tests/drift-check.test.ts"]) {
      expect(created.out.files, f).not.toContain(f);
      expect(existsSync(join(root, f)), f).toBe(false);
    }
    expect(findTokens(root)).toEqual([]);
  });

  test("the plugin's .gitignore lists add-skill's lock, which sits in the plugin's folder (#309)", () => {
    expect(readFileSync(join(root, "plugins/shop/.gitignore"), "utf8").split("\n")).toContain(PLUGIN_LOCK);
  });

  test("adds one entry to each root marketplace file, keeping its formatting and the other plugins", () => {
    for (const m of MARKETS) {
      const text = readFileSync(join(root, m), "utf8");
      expect(text, m).toStartWith(market.slice(0, market.lastIndexOf("    }") + 5));
      expect(text).toContain('"owner": { "name": "Acme", "url": "https://github.com/acme" }');
      const parsed = JSON.parse(text);
      expect(parsed.name).toBe("acme");
      expect(parsed.plugins).toEqual([
        { name: "other", source: "./plugins/other", description: "Another plugin.", category: "shopping" },
        { name: "shop", source: "./plugins/shop", description: "Shop things." },
      ]);
    }
    expect(created.out.marketplaces).toEqual(MARKETS);
  });

  test("writes <plugin>-ci.yml and <plugin>-release.yml at the repo root, path-filtered to the plugin, with prefixed tags", () => {
    expect(readFileSync(join(root, ".github/workflows/other-ci.yml"), "utf8")).toBe(otherCi);
    const ci = readFileSync(join(root, ".github/workflows/shop-ci.yml"), "utf8");
    const release = readFileSync(join(root, ".github/workflows/shop-release.yml"), "utf8");
    for (const [wf, file] of [[ci, "shop-ci.yml"], [release, "shop-release.yml"]] as const) {
      expect(wf).not.toContain("#@");
      expect(wf).toContain(`name: ${file.replace(".yml", "")}\n`);
      expect(wf).toContain(`    paths:\n      - plugins/shop/**\n      - .github/workflows/${file}\n`);
      expect(wf).toContain("PLUGIN_DIR: plugins/shop\n");
      expect(wf).toContain("working-directory: plugins/shop\n");
    }
    expect(ci).toMatch(/pull_request:\n {4}paths:/);
    expect(ci).toContain('--base main --dir "$PLUGIN_DIR"');
    expect(ci).toContain("run: bun scripts/browser-tests.ts origin/main .github/workflows/shop-ci.yml\n");
    expect(release).toContain("TAG_PREFIX: shop-v\n");
    expect(release).toContain('tag="$TAG_PREFIX$version"');
    expect(release).toContain('--title "shop v$VERSION" "${notes[@]}" --latest=false');
    // Notes start at this plugin's previous tag, never another plugin's release in the repo.
    expect(release).toContain('grep -E "^${TAG_PREFIX}[0-9]+\\.[0-9]+\\.[0-9]+$"');
    expect(release).toContain('notes+=(--notes-start-tag "$prev")');
    expect(release).toContain('gh release edit "$TAG" --draft=false --latest=false');
    expect(release).toContain("working-directory: plugins/shop/skills/${{ matrix.skill }}/cli");
    expect(release).toContain('bun "$PLUGIN_DIR/scripts/fixed-in.ts" "$TAG" --repo "$GITHUB_REPOSITORY" --branch main --dir "$PLUGIN_DIR"');
  });

  // The green gate lints the Starter's workflows in place; this lints what the layout lines make of them.
  test.skipIf(!Bun.which("actionlint"))("actionlint passes on the generated workflows (skipped without actionlint)", () => {
    const files = ["shop-ci.yml", "shop-release.yml"].map((f) => join(root, ".github/workflows", f));
    const proc = Bun.spawnSync(["actionlint", ...files], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode, proc.stdout.toString() + proc.stderr.toString()).toBe(0);
  });

  test("the Feedback skill, README and Deploy skill name the shared repo, the plugin's label and its tags", () => {
    const dir = join(root, "plugins/shop");
    const fb = readFileSync(join(dir, "skills/shop-feedback/SKILL.md"), "utf8");
    expect(fb).not.toContain("#@");
    for (const s of ["gh issue create --repo acme/plugins --title \"$title\" --label shop --label <label>", "labels=shop,<label>", "fixed-in:shop-vX.Y.Z", "Every issue also gets the label `shop`", `--search '"feature: <skill>:" in:title'`]) {
      expect(fb).toContain(s);
    }
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    expect(readme).not.toContain("#@");
    for (const s of ["/plugin marketplace add acme/plugins", "/plugin install shop@acme", "`shop-v<version>`", "bash plugins/shop/skills/<skill>/install.sh", "--label shop", ".github/workflows/shop-release.yml"]) {
      expect(readme).toContain(s);
    }
    expect(readme).not.toContain("codex plugin");
    const deploy = readFileSync(join(dir, "skills/shop-deploy/SKILL.md"), "utf8");
    expect(deploy).toContain("plugins/shop/skills/<skill>/");
    expect(deploy).toContain("`shop-v<version>`");
  });

  test("add-skill reads the layout from generated.json: install.sh downloads from <plugin>-v<version>", () => {
    const dir = join(root, "plugins/shop");
    const added = run(ADD_SKILL, ["--dir", dir, "--skill", "shop", "--origin", "https://www.shop.example", "--auth", "none", "--daily-check", "on"], env);
    expect(added.code, JSON.stringify(added.out)).toBe(0);
    expect(readFileSync(join(dir, "skills/shop/install.sh"), "utf8")).toContain('TAG_PREFIX="shop-v"');
    expect(findTokens(root)).toEqual([]);
    // A plugin in its own repo keeps v<version>.
    const own = join(work, "own-prefix");
    expect(run(NEW, newArgs(own, ["--no-labels"]), env).code).toBe(0);
    expect(run(ADD_SKILL, ["--dir", own, "--skill", "shop", "--origin", "https://www.shop.example", "--auth", "none", "--daily-check", "on"], env).code).toBe(0);
    expect(readFileSync(join(own, "skills/shop/install.sh"), "utf8")).toContain('TAG_PREFIX="v"');
    expect(readJson(join(own, "generated.json"))).toMatchObject({ pluginDir: ".", tagPrefix: "v" });
  }, 30_000);

  test("the plugin's own script and version tests pass in its folder", () => {
    const proc = Bun.spawnSync([process.execPath, "test", "./tests"], { cwd: join(root, "plugins/shop"), stdout: "pipe", stderr: "pipe", env: cleanEnv() });
    const out = proc.stderr.toString().replace(/\x1b\[[0-9;]*m/g, "");
    expect(out).toMatch(/^ 0 fail$/m);
    expect(proc.exitCode, out).toBe(0);
  }, 60_000);

  test("creates the shared labels and one named after the plugin", () => {
    const bin = join(work, "gh-bin-into");
    const log = join(work, "gh-into.log");
    write(join(bin, "gh"), `#!/bin/sh\necho "$@" >> "${log}"\nexit 0\n`, 0o755);
    const r = run(NEW, intoArgs(monorepo("mono-labels")), { ...env, PATH: `${bin}:${process.env.PATH}` });
    expect(r.code, JSON.stringify(r.out)).toBe(0);
    // No ci-session in a shared repo: it gets no daily drift check (review 3).
    const names = ["feature", "drift", "bug", "unverified", "needs-account", "shop"];
    expect(r.out.labels).toEqual({ created: names });
    const calls = readFileSync(log, "utf8").trim().split("\n");
    for (const [i, name] of names.entries()) expect(calls[i]).toStartWith(`label create ${name} --repo acme/plugins --force`);
  });

  test("refuses, writing nothing, a root without marketplace files, an existing plugin folder, workflow or marketplace entry", () => {
    const bare = join(work, "mono-bare");
    write(join(bare, "README.md"), "x");
    const noMarket = run(NEW, intoArgs(bare, ["--no-labels"]), env);
    expect(noMarket.code).toBe(1);
    expect(noMarket.out.error.message).toContain("no marketplace file");
    expect(existsSync(join(bare, "plugins"))).toBe(false);

    const cases: [string, (r: string) => void, string][] = [
      ["mono-dir", (r) => write(join(r, "plugins/shop/README.md"), "x"), "plugins/shop"],
      ["mono-wf", (r) => write(join(r, ".github/workflows/shop-release.yml"), "x"), "shop-release.yml"],
      ["mono-listed", (r) => write(join(r, ".cursor-plugin/marketplace.json"), JSON.stringify({ name: "acme", plugins: [{ name: "shop", source: "./x" }] })), "already lists"],
    ];
    for (const [name, prepare, message] of cases) {
      const r = monorepo(name);
      prepare(r);
      const out = run(NEW, intoArgs(r, ["--no-labels"]), env);
      expect(out.code, name).toBe(1);
      expect(out.out.error.message, name).toContain(message);
      expect(readFileSync(join(r, ".claude-plugin/marketplace.json"), "utf8"), name).toBe(market);
      expect(existsSync(join(r, ".github/workflows/shop-ci.yml")), name).toBe(false);
    }
    expect(run(NEW, [...intoArgs(monorepo("mono-both"), ["--no-labels"]), "--dir", join(work, "x")], env).out.error.message).toContain("pass either --dir");
    expect(run(NEW, intoArgs(monorepo("mono-neither"), ["--no-labels"]).slice(2), env).out.error.message).toContain("pass either --dir");
  }, 30_000);
});

// Windows smoke (2026-10-18): new.ts skips the Starter's .github/workflows by comparing with
// ".github/workflows"; Windows' "\" made it copy the workflows twice and refuse to overwrite.
describe("copyTemplate skip", () => {
  test("sees nested paths with / on every OS", () => {
    const src = mkdtempSync(join(tmpdir(), "copy-skip-src-"));
    const dest = mkdtempSync(join(tmpdir(), "copy-skip-dest-"));
    try {
      mkdirSync(join(src, ".github", "workflows"), { recursive: true });
      writeFileSync(join(src, ".github", "workflows", "ci.yml"), "x");
      writeFileSync(join(src, "README.md"), "y");
      const seen: string[] = [];
      const written = copyTemplate(src, join(dest, "out"), {}, { skip: (rel) => (seen.push(rel), rel === ".github/workflows") });
      expect(seen).toContain(".github/workflows");
      expect(seen.every((r) => !r.includes("\\"))).toBe(true);
      expect(written).toEqual(["README.md"]);
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(dest, { recursive: true, force: true });
    }
  });
});

// Windows smoke (2026-10-18): a Windows checkout has CRLF endings, and the layout lines stayed.
describe("applyLayout with CRLF", () => {
  test("keeps the layout's lines without their marker and drops the other's, keeping CRLF", () => {
    const text = "a\r\n  #@shared paths: x\r\n  #@standalone gone\r\n#@shared\r\nb\r\n";
    expect(applyLayout(text, "shared")).toBe("a\r\n  paths: x\r\n\r\nb\r\n");
    expect(applyLayout(text, "standalone")).toBe("a\r\n  gone\r\nb\r\n");
    expect(applyLayout("x\n#@shared y\n", "shared")).toBe("x\ny\n");
  });
});

describe("applyAuth", () => {
  test("keeps the auth's blocks without their markers and drops the other's, in TypeScript and with CRLF (#240)", () => {
    const ts = "a\n  //#@login\n  login: {},\n  // #@none\n  // bootstrap\n  //#@end\nb\n";
    expect(applyAuth(ts, "login")).toBe("a\n  login: {},\nb\n");
    expect(applyAuth(ts, "none")).toBe("a\n  // bootstrap\nb\n");
    const md = "a\r\n#@login\r\nsigned in\r\n#@end\r\nb\r\n";
    expect(applyAuth(md, "none")).toBe("a\r\nb\r\n");
    expect(applyAuth(md, "login")).toBe("a\r\nsigned in\r\nb\r\n");
    expect(applyAuth("x #@login\n", "none")).toBe("x #@login\n"); // a marker is a line of its own
  });
});
