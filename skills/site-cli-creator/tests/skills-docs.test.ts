// Structural tests for the agent-facing skills, manifests and marketplace wiring.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { assertOutputSchema } from "../starter/skill/cli/src/runtime/output";
import { applyAuth } from "../tools/lib/template";

// tests/ → skills/site-cli-creator → skills → the repo root, which is the plugin root
const PLUGIN = resolve(import.meta.dir, "../../..");
const REPO = PLUGIN;
// The hoaj/site-cli-creator wiring (README, workflow, SPEC) needs the whole repo; a copy of just
// the plugin files runs everything else. CI always checks out the whole repo.
const IN_REPO = existsSync(join(REPO, ".github/workflows/site-cli-creator.yml")) && existsSync(join(REPO, "SPEC.md"));
const REPO_REASON = IN_REPO ? "" : " (skipped: not inside the hoaj/site-cli-creator checkout)";
if (!IN_REPO && process.env.GITHUB_ACTIONS) throw new Error(`expected the hoaj/site-cli-creator checkout above ${PLUGIN}`);
const GEN = join(PLUGIN, "skills/site-cli-creator");
const TOKENS = new Set(["__PLUGIN__", "__SKILL__", "__REPO__", "__OWNER__", "__DESCRIPTION__", "__MAINTAINER__", "__GENERATOR_VERSION__", "__ORIGIN__", "__SITE__", "__AUTH__", "__PREFIX__", "__PLUGIN_DIR__", "__MARKETPLACE__"]);

const read = (p: string) => readFileSync(p, "utf8");

function frontmatter(md: string): Record<string, string> {
  const m = md.match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) throw new Error("no frontmatter");
  return Bun.YAML.parse(m[1]!) as Record<string, string>;
}

function links(md: string): string[] {
  return [...md.matchAll(/\]\(([^)#]+\.md)\)/g)].map((m) => m[1]!).filter((l) => !l.startsWith("http"));
}

describe("manifests", () => {
  const paths = [".claude-plugin/plugin.json", ".cursor-plugin/plugin.json", ".github/plugin/plugin.json"];
  const manifests = paths.map((p) => JSON.parse(read(join(PLUGIN, p))));

  test("version 0.37.0, both skills exist", () => {
    manifests.forEach((m) => {
      expect(m.name).toBe("site-cli-creator");
      expect(m.version).toBe("0.49.1");
      expect(m.skills).toEqual(["./skills/site-cli-creator", "./skills/site-cli-creator-feedback"]);
      for (const s of m.skills) expect(existsSync(join(PLUGIN, s, "SKILL.md"))).toBe(true);
    });
  });

  test("every manifest has the same fields and points at hoaj/site-cli-creator", () => {
    manifests.forEach((m) => {
      expect(Object.keys(m).sort()).toEqual(["author", "description", "homepage", "keywords", "license", "name", "repository", "skills", "version"]);
      expect(m.repository).toBe("https://github.com/hoaj/site-cli-creator");
      expect(m.homepage).toBe("https://github.com/hoaj/site-cli-creator");
    });
  });

  test("the Codex manifest is Claude Code's, with the skills folder", () => {
    expect(JSON.parse(read(join(PLUGIN, ".codex-plugin/plugin.json")))).toEqual({ ...manifests[0], skills: "./skills/" });
  });

  // As in a generated plugin: the repo is its own marketplace on every agent host. The hoaj marketplace in hoaj/agent-marketplace lists it too.
  test.skipIf(!IN_REPO)(`a marketplace for every agent host; the README installs from the hoaj marketplace${REPO_REASON}`, () => {
    for (const p of [".claude-plugin/marketplace.json", ".cursor-plugin/marketplace.json", ".github/plugin/marketplace.json"]) {
      const { description } = manifests[0];
      expect(JSON.parse(read(join(REPO, p))), p).toEqual({ name: "site-cli-creator", owner: manifests[0].author, metadata: { description }, plugins: [{ name: "site-cli-creator", source: "./", description }] });
    }
    expect(JSON.parse(read(join(REPO, ".agents/plugins/marketplace.json")))).toEqual({
      name: "site-cli-creator",
      interface: { displayName: "site-cli-creator" },
      plugins: [{ name: "site-cli-creator", source: { source: "local", path: "./" }, policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity" }],
    });
    const readme = read(join(REPO, "README.md"));
    expect(readme).toContain("/plugin marketplace add hoaj/agent-marketplace");
    expect(readme).toContain("/plugin install site-cli-creator@hoaj");
    expect(readme).toContain("[site-cli-creator](./skills/site-cli-creator)");
  });
});

describe("skills", () => {
  const skills = {
    generator: join(GEN, "SKILL.md"),
    generatorFeedback: join(PLUGIN, "skills/site-cli-creator-feedback/SKILL.md"),
    starterSkill: join(GEN, "starter/skill/SKILL.md"),
    starterFeedback: join(GEN, "starter/feedback/SKILL.md"),
    starterDeploy: join(GEN, "starter/deploy/SKILL.md"),
  };

  test("frontmatter holds only name and description", () => {
    const starterSkill = read(skills.starterSkill);
    for (const md of [...Object.values(skills).map(read), applyAuth(starterSkill, "login"), applyAuth(starterSkill, "none")]) {
      const fm = frontmatter(md);
      expect(Object.keys(fm).sort()).toEqual(["description", "name"]);
      expect(fm.description!.length).toBeLessThanOrEqual(1024);
    }
  });

  test("generator SKILL.md stays short and every linked reference exists", () => {
    const md = read(skills.generator);
    expect(md.split("\n").length).toBeLessThanOrEqual(150);
    for (const f of ["new", "add-skill", "add-task", "fix", "upgrade", "merge", "contracts"]) expect(md).toContain(`reference/${f}.md`);
    for (const p of [skills.generator, ...["new", "add-skill", "add-task", "fix", "upgrade", "merge", "contracts"].map((f) => join(GEN, "reference", `${f}.md`))]) {
      for (const l of links(read(p))) expect(existsSync(resolve(dirname(p), l))).toBe(true);
    }
  });

  test("tool commands in the generator SKILL.md match the architecture", () => {
    const md = read(skills.generator);
    for (const t of ["new.ts --dir", "add-skill.ts --dir", "capture.ts --skill-dir", "draft-contract.ts", "regen.ts --skill-dir", "upgrade.ts --dir", "rename-segment.ts --skill-dir"]) expect(md).toContain(t);
  });

  test.each(["login", "none"] as const)("starter skill SKILL.md follows SPEC §8 (auth %s)", (auth) => {
    const md = applyAuth(read(skills.starterSkill), auth);
    const lines = md.trimEnd().split("\n").length;
    expect(lines).toBeGreaterThanOrEqual(45);
    expect(lines).toBeLessThanOrEqual(60);
    expect(md).toMatch(/^---\n[\s\S]*?\n---\n<!-- version: 0\.1\.0 -->\n/);
    const start = md.indexOf("<!-- commands:start -->");
    const end = md.indexOf("<!-- commands:end -->");
    expect(start).toBeGreaterThan(md.indexOf("## Commands"));
    expect(end).toBeGreaterThan(start);
    const fails = md.slice(md.indexOf("## When it fails"), md.indexOf("## When NOT to use"));
    for (const code of ["| 1 | bug", "| 2 | input", "| 3 | drift", ...(auth === "login" ? ["| 4 | session"] : []), "| 5 | network"]) expect(fails).toContain(code);
    for (const s of ["bash <this skill's folder>/install.sh", "Git Bash", "--account <id>", "__PLUGIN__-feedback", "check", "never work around Drift"]) expect(fails).toContain(s);
    expect(md).toContain("## When NOT to use");
  });

  test("starter feedback SKILL.md follows SPEC §10", () => {
    const md = read(skills.starterFeedback);
    expect(md).toMatch(/^---\n[\s\S]*?\n---\n<!-- version: 0\.1\.0 -->\n/);
    expect(frontmatter(md).name).toBe("__PLUGIN__-feedback");
    for (const s of ["fixed-in", "on its way", "bug: <bug key>", "feature: <skill>: <Task in plain words>", "/issues/new", "Drift is no exception", "gh issue create --repo __REPO__"]) expect(md).toContain(s);
  });

  test("starter deploy SKILL.md is host-neutral: the contract, a host pick, no Railway commands, with only plugin-level tokens", () => {
    const md = read(skills.starterDeploy);
    expect(md).toMatch(/^---\n[\s\S]*?\n---\n<!-- version: 0\.1\.0 -->\n/);
    expect(frontmatter(md).name).toBe("__PLUGIN__-deploy");
    expect(md.trimEnd().split("\n").length).toBeLessThanOrEqual(140);
    for (const t of ["__SKILL__", "__ORIGIN__", "__AUTH__"]) expect(md).not.toContain(t);
    for (const s of ["/data", "/healthz", "/setup", "/mcp", "OWNER_PASSWORD_HASH", "--hash-password", "openssl rand", "PUBLIC_URL", "disableClaudeAiConnectors"]) expect(md).toContain(s);
    expect(md).toMatch(/\]\(hosts\/railway\.md\)/);
    expect(existsSync(join(dirname(skills.starterDeploy), "hosts/railway.md"))).toBe(true);
    expect(md).not.toMatch(/`railway /);
    expect(md).not.toContain("railway.json");
  });

  test("starter deploy hosts/railway.md holds the verified Railway steps, with only plugin-level tokens", () => {
    const md = read(join(GEN, "starter/deploy/hosts/railway.md"));
    for (const t of ["__SKILL__", "__ORIGIN__", "__AUTH__"]) expect(md).not.toContain(t);
    for (const s of [
      "railway init",
      "railway status",
      "railway volume --service <service-id> add --mount-path /data",
      "railway variable set",
      "railway domain status",
      "healthcheckPath",
      "railway redeploy",
      "railway up --service <service-id>",
      "/healthz",
      "/setup",
    ]) expect(md).toContain(s);
    expect(md).not.toContain("railway volume add --service");
    expect(md).not.toContain("railway.json");
  });

  test("the CLI skill's starter folder holds no host-specific file", () => {
    const names = readdirSync(join(GEN, "starter/skill"));
    expect(names).toContain("Dockerfile");
    expect(names).toContain(".dockerignore");
    for (const n of names) expect(n).not.toMatch(/^railway\.|^fly\.toml$|^render\.yaml$/);
  });

  test("starter Dockerfile builds the binary from cli/ and runs mcp --http on a distroless image", () => {
    const df = read(join(GEN, "starter/skill/Dockerfile"));
    expect(df).toContain("COPY cli/");
    expect(df).toMatch(/bun build\.ts "\$t" \/out\/__SKILL__/);
    expect(df).toContain("bun-linux-x64");
    expect(df).toContain("bun-linux-arm64");
    expect(df).toMatch(/^FROM gcr\.io\/distroless\/cc-debian12/m);
    expect(df).toContain("HOME=/data");
    expect(df).toMatch(/^EXPOSE 8080$/m);
    expect(df).toContain('ENTRYPOINT ["/usr/local/bin/__SKILL__", "mcp", "--http"]');
    const ignore = read(join(GEN, "starter/skill/.dockerignore")).split("\n");
    for (const f of ["bin/", "captures/", "cli/node_modules/", "cli/dist/", "cli/tests/"]) expect(ignore).toContain(f);
  });

  test("generator feedback files on hoaj/site-cli-creator without a label, which needs rights on the repo", () => {
    const md = read(skills.generatorFeedback);
    expect(md).toContain("gh issue create --repo hoaj/site-cli-creator --title");
    expect(md).toContain("https://github.com/hoaj/site-cli-creator/issues/new?title=");
    expect(md).not.toMatch(/--label|[?&]labels=|gh label/);
    expect(md).toContain("https://github.com/hoaj/site-cli-creator/security"); // a vulnerability is never a public issue
    expect(md).not.toContain("hoaj/skills");
  });

  test("friction in any mode goes to site-cli-creator-feedback, so the next build goes better", () => {
    const rules = read(skills.generator).split("\n## Rules\n")[1]!.split("\n## ")[0]!;
    expect(rules).toMatch(/friction.*`site-cli-creator-feedback`/i);
    for (const s of ["`<plugin>-feedback`", "at the end of the mode", "never holds up the PR", "file nothing", "blocker"]) expect(rules).toContain(s); // not the plugin's own Feedback skill; don't interrupt a Capture; an unattended run must not stall waiting for a yes
    expect(frontmatter(read(skills.generatorFeedback)).description).toMatch(/friction/i);
  });

  test("starter files use only known placeholder tokens", () => {
    for (const p of [skills.starterSkill, skills.starterFeedback, skills.starterDeploy, join(GEN, "starter/plugin/README.md")]) {
      for (const [t] of read(p).matchAll(/__[A-Z_]+__/g)) expect(TOKENS.has(t)).toBe(true);
    }
  });
});

// Every `bun <gen>/tools/<tool>.ts ...` line in the guidance uses only flags that tool's USAGE declares.
describe("guidance matches the tools' interfaces", () => {
  const docs = [join(GEN, "SKILL.md"), ...["new", "add-skill", "add-task", "fix", "upgrade", "merge", "contracts"].map((f) => join(GEN, "reference", `${f}.md`))];
  const usage = (tool: string) => {
    const src = read(join(GEN, "tools", `${tool}.ts`));
    const m = src.match(/const USAGE =\s*["'`](.*)["'`];/);
    if (!m) throw new Error(`${tool}.ts has no USAGE`);
    return m[1]!;
  };

  test("tool flags", () => {
    let seen = 0;
    for (const p of docs) {
      for (const [, tool, rest] of read(p).matchAll(/bun <gen>\/tools\/([\w-]+)\.ts([^\n]*)/g)) {
        const u = usage(tool!);
        for (const [flag] of rest!.split(/\s#\s/)[0]!.matchAll(/--[a-z][a-z-]*/g)) {
          // --help is every tool's (tools/lib/args.ts), not in each USAGE.
          expect({ doc: p, tool, flag, ok: flag === "--help" || u.includes(`${flag} `) || u.includes(`${flag}]`) || u.endsWith(flag) }).toMatchObject({ ok: true });
        }
        seen++;
      }
    }
    expect(seen).toBeGreaterThanOrEqual(10);
  });

  test("plugin commands the guidance runs exist in the Starter code", () => {
    const pkg = JSON.parse(read(join(GEN, "starter/plugin/package.json")));
    expect(pkg.scripts.bump).toBeDefined();
    expect(pkg.scripts.test).toBeDefined();
    const main = read(join(GEN, "starter/skill/cli/src/main.ts"));
    for (const b of ["login", "check", "doctor", "version", "help"]) expect(main).toContain(`"${b}"`);
    expect(read(join(GEN, "starter/skill/cli/src/runtime/check.ts"))).toContain("writes");
  });

  test("every fixture example in contracts.md exists", () => {
    const md = read(join(GEN, "reference/contracts.md"));
    const files = [...md.matchAll(/`((?:login|none)\/[\w/.-]+\.ts)`/g)].map((m) => m[1]!);
    expect(files.length).toBeGreaterThanOrEqual(10);
    for (const f of files) expect({ f, exists: existsSync(join(GEN, "fixtures/expected", f)) }).toEqual({ f, exists: true });
  });
});

describe("SPEC behaviours in the skills", () => {
  test("starter feedback passes the key to gh byte for byte: a Fingerprint with $ survives the shell", () => {
    const md = read(join(GEN, "starter/feedback/SKILL.md"));
    expect(md).not.toContain('"\\"<key>\\" in:title"');
    expect(md).not.toContain('--title "<title>"');
    const block = md.slice(md.indexOf("key=$(cat <<'EOF'"), md.indexOf("```", md.indexOf("key=$(cat <<'EOF'")));
    const key = "shop:shop:listItems:zod:data.$values[].$type:invalid_type";
    // Run the documented snippet with gh replaced by printf, as the agent's bash would.
    const script = block.replace("<key>", key).replace(/^gh issue list .*$/m, `printf '%s' "$key"`);
    const p = Bun.spawnSync(["bash", "-c", script], { stdout: "pipe", stderr: "pipe" });
    expect(p.stdout.toString()).toBe(key);
    expect(md).toContain('--title "$title"');
    expect(md).toContain("first row that fits");
  });

  test("starter feedback dedups by exact title and covers all five outcomes", () => {
    const md = read(join(GEN, "starter/feedback/SKILL.md"));
    expect(md).toContain("exactly the title");
    for (const s of ["open issue", "closed, `fixed-in` newer", "closed, no `fixed-in` label (Drift: only when closed in the last 24 hours)", "Drift closed over 24 hours ago with no `fixed-in` label", "links the closed one", "| none | create an issue"]) expect(md).toContain(s);
    expect(md).toContain("--label feature");
    // Drift and bugs carry their own labels, so the queue filters with one click; dedup stays by title.
    expect(md).toMatch(/\| drift \| the Fingerprint, exactly \| `drift` \|/);
    expect(md).toMatch(/\| bug \| `bug: <bug key>` \| `bug` \|/);
    expect(md).toContain("--label <label>");
    expect(md).toContain("labels=<label>");
    expect(md).toContain("one issue per entry");
    expect(md).not.toMatch(/version and OS from `<skill> version`/);
  });

  test("generator covers the maintainer rules of SPEC §13", () => {
    const md = read(join(GEN, "SKILL.md"));
    for (const s of ["unverified", "needs-account", "check --op", "## Maintainer handover", "generated.json", "ADMIN"]) expect(md).toContain(s);
    const fix = read(join(GEN, "reference/fix.md"));
    for (const s of ["--label unverified", "Fixes #<n>", "site-cli-creator-feedback"]) expect(fix).toContain(s);
    for (const s of ["gh issue list --repo <owner/name> --state open --label drift", "gh issue list --repo <owner/name> --state open --label bug"]) expect(fix).toContain(s);
    for (const s of ["`drift`", "`bug`"]) expect(read(join(GEN, "reference/new.md"))).toContain(s);
  });

  test("every mode that opens a PR reviews and merges it with merge.md; none leaves the merge to the maintainer", () => {
    const files = ["SKILL.md", ...["new", "add-skill", "add-task", "fix", "upgrade", "merge"].map((f) => `reference/${f}.md`)];
    const texts: [string, string][] = [...files.map((f): [string, string] => [f, read(join(GEN, f))]), ["SPEC.md", read(join(REPO, "SPEC.md"))]];
    const leaves = /maintainer merges|maintainer to merge|waits? for the maintainer|never merges itself|auto-?merge|\| the maintainer \|$/i;
    for (const [f, md] of texts) expect({ f, line: md.split("\n").find((l) => leaves.test(l)) ?? null }).toEqual({ f, line: null });
    for (const f of ["new", "add-skill", "add-task", "fix", "upgrade"]) expect(read(join(GEN, `reference/${f}.md`))).toContain("[merge.md](merge.md)");
    // "Done when" is where an agent stops: it must name the merge too, not only the open PR.
    for (const f of ["add-skill", "add-task", "fix", "upgrade"])
      expect(read(join(GEN, `reference/${f}.md`)).split("\n").find((l) => l.startsWith("Done when"))).toContain("reviewed and merged ([merge.md](merge.md))");
    for (const f of ["new", "merge"]) expect(read(join(GEN, `reference/${f}.md`))).not.toMatch(/`gh run watch(?! <run>)/);
    // Only Claude Code has the standing yes; any other agent merges what it could before, a verified Drift fix.
    for (const f of ["SKILL.md", "reference/merge.md"]) expect(read(join(GEN, f))).toMatch(/Claude Code[^\n]*any other agent[^\n]*Drift[^\n]*`unverified`/);
    expect(read(join(REPO, "SPEC.md"))).toMatch(/Claude Code[^\n]*any other agent[^\n]*Drift/);
    // A failed version-check must never reach the merge when the block is pasted whole.
    expect(read(join(GEN, "reference/merge.md"))).toMatch(/bun run version-check origin\/main && \\\n +gh pr merge/);
    const merge = read(join(GEN, "reference/merge.md"));
    for (const s of ["gh pr checks", "gh run view", "gh pr merge", "version-check origin/main", "--match-head-commit", "review again"]) expect(merge).toContain(s);
  });

  test("the guidance documents what dogfooding agents had to read source for", () => {
    const addTask = read(join(GEN, "reference/add-task.md"));
    for (const s of ["--script <file.ts> --headless", "default export gets the Playwright `page`", "--write-op", "--allow-read", "blockedElsewhere", "bun run typecheck", "One page, several Tasks"]) expect(addTask).toContain(s);
    expect(addTask).not.toContain("bunx");
    const contracts = read(join(GEN, "reference/contracts.md"));
    for (const s of ["## Runtime facts", "about:blank", "inputFailure", "bearerClaims", "setCookies", "**File names.**", "every** load of the start page", "don't say either in `summary`"]) expect(contracts).toContain(s);
    const fix = read(join(GEN, "reference/fix.md"));
    for (const s of ["SITE_CLI_NONINTERACTIVE=1", "A field whose type changed", "grep -l"]) expect(fix).toContain(s);
    expect(read(join(GEN, "reference/new.md"))).toContain("retry");
    expect(read(join(GEN, "SKILL.md"))).toContain("bun build.ts bun-<os>-<arch> ../bin/<skill>");
    const pkg = JSON.parse(read(join(GEN, "starter/skill/cli/package.json")));
    expect(pkg.scripts.typecheck).toBe("tsc --noEmit -p .");
  });

  test("fix mode re-captures first, then signs the CLI in from the Capture profile, so the maintainer signs in once (cold read)", () => {
    const fix = read(join(GEN, "reference/fix.md"));
    const drift = fix.slice(fix.indexOf("## 2a. Drift"), fix.indexOf("### Unverified"));
    expect(drift).toContain("login --from-profile ~/.site-cli-creator/profile");
    expect(drift.indexOf("tools/capture.ts")).toBeGreaterThan(-1);
    expect(drift.indexOf("tools/capture.ts")).toBeLessThan(drift.indexOf("login --from-profile"));
    const md = read(join(GEN, "SKILL.md"));
    const line = md.split("\n").find((l) => l.startsWith("- Drift:")) ?? "";
    expect(line).toContain("login --from-profile");
    expect(line.indexOf("re-capture")).toBeLessThan(line.indexOf("login --from-profile"));
  });

  test("contracts.md's needs constants fit the variables draft-contract drafts (REST query values are strings) (cold read)", () => {
    const contracts = read(join(GEN, "reference/contracts.md"));
    expect(contracts).toContain('limit: { value: "1" }');
    expect(contracts).not.toMatch(/^needs: .*\{ value: \d/m);
    expect(contracts).toContain("A constant must fit its variable's schema");
    for (const s of ["no needs entry for", "does not fit variables"]) expect(contracts).toContain(s);
  });

  test("no shipped file names hoaj/plugins, and new.md counts a shared repo's labels right (#205)", () => {
    const files = (dir: string) => readdirSync(join(PLUGIN, dir), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
    const folders = ["SKILL.md", "reference", "tools", "starter"].map((p) => `skills/site-cli-creator/${p}`).concat("skills/site-cli-creator-feedback", ".claude-plugin", ".cursor-plugin", ".codex-plugin", ".github/plugin", ".agents/plugins");
    const shipped = [join(PLUGIN, "README.md"), ...folders.flatMap((p) => (p.endsWith(".md") ? [join(PLUGIN, p)] : files(p)))].filter((f) => !f.includes("node_modules"));
    expect(shipped.length).toBeGreaterThan(50);
    expect(shipped.filter((f) => read(f).includes("hoaj/plugins"))).toEqual([]);
    const shared = read(join(GEN, "reference/new.md")).split("## Into a shared repo")[1]!;
    expect(shared).not.toContain("six labels");
    expect(shared).toContain("all of step 3's labels except `ci-session`, plus the label `<plugin>`");
  });

  test("fix mode's re-capture shows the form without a person (#202)", () => {
    const fix = read(join(GEN, "reference/fix.md"));
    const recapture = fix.slice(fix.indexOf("## 2a. Drift"), fix.indexOf("2. **An `output` Fingerprint:**"));
    expect(recapture).toContain("--script <file.ts> --headless --profile <fresh folder>");
    expect(recapture).toContain('export default async (page) => { await page.waitForLoadState("networkidle"); };');
    expect(recapture).toContain("When the Task's Operation is missing, or the wait times out");
    expect(recapture).toContain("add-task.md#2-capture-each-task");
  });

  test("upgrade mode runs regen after the install and before the typecheck (#177)", () => {
    const upgrade = read(join(GEN, "reference/upgrade.md"));
    const check = upgrade.slice(upgrade.indexOf("## 5. Check"), upgrade.indexOf("## 6."));
    const order = ["bun install", "tools/regen.ts --skill-dir", "bun run typecheck", "check --writes"].map((s) => check.indexOf(s));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(check).toContain("**When `regen` fails**");
  });

  test("contracts.md says a lines field does not split at newlines, even in <pre> (#167)", () => {
    const row = read(join(GEN, "reference/contracts.md")).split("\n").find((l) => l.startsWith("| `{ css, lines: true }`")) ?? "";
    expect(row).toContain("a newline in the text is a space, even in `<pre>`");
  });

  test("contracts.md's recursive schema reads every level of a tree and passes the output check (#288)", () => {
    const cutting = read(join(GEN, "reference/contracts.md")).split("### Cutting `response` down")[1]!.split("### Persisted queries")[0]!;
    const code = /```ts\n([\s\S]*?z\.lazy[\s\S]*?)```/.exec(cutting)?.[1];
    expect(code).toBeDefined();
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(code!);
    const filter = new Function("z", `${js}\nreturn filter;`)(z) as z.ZodType;
    const tree = (depth: number, leaf: unknown): unknown => (depth === 0 ? { name: leaf } : { name: "g", filterOptions: [tree(depth - 1, leaf)] });
    expect(filter.safeParse(tree(6, "x")).success).toBe(true);
    expect(filter.safeParse(tree(6, 1)).success).toBe(false); // a wrong type six levels down is read, not dropped
    expect(() => assertOutputSchema({ name: "filter list", output: z.object({ filters: z.array(filter) }) })).not.toThrow();
  });

  test("add-task step 5 compares totals per filter flag and per pair, and contracts.md's Commands warns an API can ignore a filter beside another (#297)", () => {
    const generate = read(join(GEN, "reference/add-task.md")).split("## 5. Generate")[1]!.split("## 6.")[0]!;
    for (const s of ["once per pair of flags", "inputFailure", "never the values", "narrow differently", "no total and the first page is full", "Never drop a flag only because a full page gave the same count"]) expect(generate).toContain(s);
    const commands = read(join(GEN, "reference/contracts.md")).split("## Commands")[1]!.split("## site.ts")[0]!;
    expect(commands).toContain("ignore one filter when another");
  });

  test("contracts.md and the card step flag an output field that may hold another person's data, for a keep, coarsen or drop choice (#279)", () => {
    const cutting = read(join(GEN, "reference/contracts.md")).split("### Cutting `response` down")[1]!.split("### Persisted queries")[0]!;
    for (const s of ["Other people's data is personal data too", "not what the Capture showed", "[add-task.md](add-task.md#4-card)"]) expect(cutting).toContain(s);
    const card = read(join(GEN, "reference/add-task.md")).split("## 4. Card")[1]!.split("## 5. Generate")[0]!;
    for (const s of ["`personal:`", "keep it, coarsen it", "or drop it"]) expect(card).toContain(s);
    expect(read(join(GEN, "SKILL.md")).split("## Rules")[1]!.split("## Tools")[0]).toContain("reference/contracts.md#cutting-response-down");
    expect(read(join(REPO, "SPEC.md")).split("## 3. The Task loop")[1]!.split("## 4.")[0]).toContain("issues/279");
  });

  test("an unattended run takes its cards from a spec, writes them in the PR and leaves it unmerged until the maintainer accepts them (#290)", () => {
    const card = read(join(GEN, "reference/add-task.md")).split("## 4. Card")[1]!.split("## 5. Generate")[0]!;
    for (const s of ["**Without a person to accept it**", "under a `## Cards` heading", "stop and report instead of guessing", "[merge.md](merge.md#3-merge)", "[new.md](new.md#5-push)"]) expect(card).toContain(s);
    expect(read(join(GEN, "reference/merge.md")).split("## 3. Merge")[1]).toContain("cards taken from a spec");
    expect(read(join(GEN, "SKILL.md")).split("## Pull requests")[1]).toContain("cards came from a spec");
    expect(read(join(GEN, "SKILL.md")).split("## The Task loop")[1]!.split("## Rules")[0]).toContain("reference/add-task.md#4-card");
    expect(read(join(GEN, "reference/new.md")).split("## 5. Push")[1]!.split("## 6.")[0]).toContain("commit, but don't push");
    // Scoped to its own repo: `new --into` also has a step 5, which pushes and opens a PR.
    expect(read(join(GEN, "reference/new.md")).split("\n").find((l) => l.startsWith("Done when"))).toContain("In its own repo, with cards taken from a spec");
    expect(read(join(GEN, "reference/new.md")).split("\n").find((l) => l.startsWith("Done when"))).toContain("Into a shared repo, with cards taken from a spec and no person to accept them, done when its PR is green and reviewed with its cards in its body, unmerged ([add-task.md](add-task.md#4-card))");
    expect(read(join(GEN, "reference/add-skill.md")).split("\n").find((l) => l.startsWith("Done when"))).toContain("or, when the cards came from a spec with no person to accept them, is green and reviewed with its cards in its body ([add-task.md](add-task.md#4-card))");
    // add-skill step 1 asks the maintainer before any card exists: an unattended run needs those answers from its spec too.
    const asked = read(join(GEN, "reference/add-skill.md")).split("## 1. Ask")[1]!.split("## 2. Scaffold")[0]!.split("\n").find((l) => l.startsWith("**With no person to ask**"));
    for (const s of ["[add-task.md](add-task.md#4-card)", "**never** and **daily check**", "when either is missing, stop here and report instead of guessing", "**Proxy** not given is `no`"]) expect(asked).toContain(s);
    const spec = read(join(REPO, "SPEC.md"));
    expect(spec.split("## 3. The Task loop")[1]!.split("## 4.")[0]).toContain("the `never` list and the daily check among them");
    expect(spec.split("\n").find((l) => l.startsWith("In Claude Code, the agent that runs a mode"))).toContain("cards an unattended run took from a spec");
    expect(spec.split("## 3. The Task loop")[1]!.split("## 4.")[0]).toContain("issues/290");
  });

  test("an unattended run stops at the card step when the spec leaves a personal: field's keep, coarsen or drop choice out, and never keeps it by default (#279, #290, review)", () => {
    const card = read(join(GEN, "reference/add-task.md")).split("## 4. Card")[1]!.split("## 5. Generate")[0]!;
    const unattended = card.split("\n").find((l) => l.startsWith("**Without a person to accept it**")) ?? "";
    for (const s of ["on a public site, whether to keep, coarsen or drop a field the card flags `personal:`", "stop and report instead of guessing", "the `personal:` line with the keep, coarsen or drop choice the spec gave for each field"]) expect(unattended).toContain(s);
    expect(unattended).not.toContain("the maintainer may still choose to coarsen or drop it");
    const loop = read(join(REPO, "SPEC.md")).split("## 3. The Task loop")[1]!.split("## 4.")[0]!;
    expect(loop.split("\n").find((l) => l.trim().startsWith("An unattended run, with nobody to accept the cards"))).toContain("and, on a public site, whether to keep, coarsen or drop each field the card flags `personal:`");
  });

  test("add-task step 5 says how to look at a field's value: from source with a loose schema, on stdout only (#292)", () => {
    const generate = read(join(GEN, "reference/add-task.md")).split("## 5. Generate")[1]!.split("## 6.")[0]!;
    for (const s of ["**A choice that depends on what a field holds**", "`z.unknown()`", "SITE_CLI_NONINTERACTIVE=1 bun src/main.ts <noun> <verb>", "on stdout only", "outside the Capture's guards"]) expect(generate).toContain(s);
    for (const s of ["never put a record's data (the user's or another person's values) in any file, Capture, issue, PR or commit message", "The site's own fixed codes (an enum's values, `__typename` names, status codes) may go into a schema, a constant list in `cli/src/lib/` or a `.describe()`", "(contracts.md#an-operation-the-frontend-never-sends)"]) expect(generate.split("\n").find((l) => l.startsWith("**A choice that depends on what a field holds**"))).toContain(s);
    const cutting = read(join(GEN, "reference/contracts.md")).split("### Cutting `response` down")[1]!.split("### Persisted queries")[0]!;
    expect(cutting).toContain("[add-task.md](add-task.md#5-generate)");
  });

  test("contracts.md and call.ts say when a write that got a sign-in page is told to run again (#152)", () => {
    const hosts = read(join(GEN, "reference/contracts.md")).split("\n").find((l) => l.startsWith("- `startUrl`:")) ?? "";
    for (const s of ["(in remote mode, the Owner's new Session)", "no `refresh`, or the renewal does not succeed", "the headless refresh from the profile, never a Chrome window", "already signed in, or neither succeeds", "`next` names `login`"]) expect(hosts).toContain(s);
    const call = read(join(GEN, "starter/skill/cli/src/runtime/call.ts"));
    expect(call).toContain("// | login: 401/403, or a read's redirect to a login host ");
    expect(call).toContain("// | login: a read's redirect to a login.paths entry, or its 2xx HTML answer showing login.signedOutSelector ");
  });

  test.skipIf(!IN_REPO)(`ARCHITECTURE.md and capture.ts agree that the "nothing recorded" error never carries the refused-page sentence (#163)${REPO_REASON}`, () => {
    // Every page load the refusal rule reads is recorded as an Operation, so a refusal never comes with nothing recorded.
    const nothing = read(join(GEN, "tools/capture.ts")).split("\n").find((l) => l.includes("if (operations.length === 0) fail(")) ?? "";
    expect(nothing).toContain("were recorded");
    expect(nothing).not.toContain("refusedNote");
    const refused = read(join(REPO, "ARCHITECTURE.md")).split("\n").find((l) => l.startsWith("  - **A refused page load**")) ?? "";
    expect(refused).toContain("when its `--script` fails instead, its error ends with the same sentence");
    expect(refused).toContain("A Capture that recorded nothing never has a refused page load");
  });

  test("only a login skill's SKILL.md has the session row; only an auth none one the sign-in-wall row (#240)", () => {
    const md = read(join(GEN, "starter/skill/SKILL.md"));
    expect(applyAuth(md, "login")).toContain("| 4 | session |");
    expect(applyAuth(md, "none")).not.toContain("| 4 | session |");
    expect(applyAuth(md, "none")).toContain("`sign-in-wall`");
    expect(applyAuth(md, "login")).not.toContain("sign-in-wall");
  });

  test("starter skill SKILL.md never claims the user does a never entry's request on the site: a why says so where it fits (#261, cold read)", () => {
    const md = read(join(GEN, "starter/skill/SKILL.md"));
    expect(md).toContain("except what the lines at the end of this list name");
    expect(md).not.toContain("does on the site");
  });

  test("add-task.md closes a forbidden Task's issue naming the entry's why, never saying the user does it on the site (#311)", () => {
    const para = read(join(GEN, "reference/add-task.md")).split("\n").find((l) => l.includes("`never` list forbids")) ?? "";
    expect(para).toContain("names the entry's `why`");
    expect(para).not.toContain("on the site");
  });

  test("upgrade's site.ts step says siteTemplateDiff holds both auths' blocks, so a skill takes only its own (#240)", () => {
    const step4 = read(join(GEN, "reference/upgrade.md")).split("## 4. site.ts")[1]?.split("\n## ")[0] ?? "";
    for (const marker of ["//#@login", "//#@none", "//#@end"]) expect(step4).toContain(marker);
  });

  test("where a dev run keeps its state, and SITE_CLI_HOME for a throwaway build, is said where agents run the CLI from source (#239, #243)", () => {
    const rule = read(join(GEN, "SKILL.md")).split("\n").find((l) => l.includes("Run the CLI from source while developing")) ?? "";
    const step4 = read(join(GEN, "reference/add-skill.md")).split("## 4. Fill in `site.ts`")[1]?.split("\n## ")[0] ?? "";
    for (const doc of [rule, step4]) {
      expect(doc).toContain("~/.site-cli-creator/clis/<plugin>/");
      expect(doc).toContain("SITE_CLI_HOME");
      // An agent's shell often starts fresh for every command, so an `export` never reaches the next run.
      expect(doc).not.toContain("export SITE_CLI_HOME");
      expect(doc).toContain("SITE_CLI_HOME=<that dir>");
    }
  });
});

describe.skipIf(!IN_REPO)(`generator CI workflow${REPO_REASON}`, () => {
  const wf = IN_REPO ? read(join(REPO, ".github/workflows/site-cli-creator.yml")) : "";
  test("the test job type-checks the generator and the Starter CLI before testing", () => {
    const job = wf.slice(wf.indexOf("  test:"), wf.indexOf("  smoke:"));
    expect(job.match(/bun x tsc --noEmit -p \./g)?.length).toBe(2);
    expect(job).toContain("working-directory: ${{ env.SKILL_DIR }}/starter/skill/cli");
    expect(job.indexOf("tsc")).toBeLessThan(job.indexOf("run: bun test"));
    expect(existsSync(join(PLUGIN, "tsconfig.json"))).toBe(true);
  });

  test("the docker job builds the fixture plugin's Dockerfile and checks the running container", () => {
    const job = wf.slice(wf.indexOf("  docker:"));
    expect(job).toContain("needs: test");
    expect(job).toContain("runs-on: ubuntu-latest");
    expect(job).toContain("scaffold-fixture.sh");
    for (const s of ['docker build -t fixture-remote "$PLUGIN_DIR/skills/fixture"', "docker run -d --name fixture-remote -p 8080:8080", "OWNER_PASSWORD=ci-owner-password", "PUBLIC_URL=http://localhost:8080", "http://localhost:8080/healthz", "oauth-protected-resource", "http://localhost:8080/mcp", "/setup", "docker logs fixture-remote"]) {
      expect(job).toContain(s);
    }
  });

  test("smoke and docker scaffold the fixture with the one shared script", () => {
    const script = read(join(REPO, ".github/scripts/scaffold-fixture.sh"));
    for (const s of ["tools/new.ts", "tools/add-skill.ts", '--origin "$origin"', "copyExpected", "bun install", "tools/regen.ts"]) expect(script).toContain(s);
    expect(wf.match(/bash \.github\/scripts\/scaffold-fixture\.sh/g)?.length).toBe(2);
    expect(wf).not.toContain("tools/new.ts");
  });

  test("smoke builds and runs each target on its own runner, all five on every run (#129)", () => {
    const smoke = wf.slice(wf.indexOf("  smoke:"), wf.indexOf("  docker:"));
    expect(wf).not.toContain("run-smoke");
    expect(smoke).toContain("runs-on: ${{ matrix.os }}");
    expect(smoke).not.toContain("github.event_name");
    expect(smoke).not.toContain("fromJSON");
    for (const t of ["darwin-x64", "darwin-arm64", "linux-x64", "linux-arm64", "windows-x64"]) expect(smoke).toContain(`target: ${t}`);
    for (const os of ["macos-15-intel", "macos-latest", "ubuntu-24.04-arm", "windows-latest"]) expect(smoke).toContain(`os: ${os}`);
    expect(smoke).toContain('bun build.ts "bun-$TARGET"');
  });

  test("smoke deletes the scaffolded plugin and the generator's node_modules before it runs the binary, which has no node_modules beside it", () => {
    const smoke = wf.slice(wf.indexOf("  smoke:"), wf.indexOf("  docker:"));
    const rm = smoke.indexOf('rm -rf "$RUNNER_TEMP/smoke-plugin" "$GENERATOR/node_modules"');
    expect(rm).toBeGreaterThan(smoke.indexOf("bun build.ts"));
    expect(rm).toBeLessThan(smoke.indexOf("test ! -e node_modules"));
    expect(rm).toBeLessThan(smoke.indexOf("run help.json help"));
    expect(smoke).toContain('"$RUNNER_TEMP/smoke-bin/fixture-$TARGET$ext"');
  });

  test("smoke covers help, version, fetch, Chrome launch, route.abort, a headless sign-in and transport browser (SPEC §9, #129)", () => {
    const run = wf.slice(wf.indexOf("  smoke:"), wf.indexOf("  docker:"));
    for (const s of ["run help.json help", "run version.json version", `fixtures/site/server.ts" --auth none --port 4310`, "run selftest.json selftest --url", "run show.json subscription show", "run check.json check --writes", "codesign --force --sign -", "Unblock-File", "google-chrome-stable_current_arm64.deb", "test ! -e node_modules", `fixtures/site/server.ts" --auth login --port 4311`, "SITE_CLI_TEST=1", 'BIN="$LOGIN_BIN" run login.json login', 'BIN="$LOGIN_BIN" run show-login.json subscription show', '"$RUNNER_TEMP/smoke-bin/fixture-login-$TARGET$ext"']) {
      expect(run).toContain(s);
    }
    const script = read(join(REPO, ".github/scripts/scaffold-fixture.sh"));
    for (const s of ["add_fixture fixture none http://127.0.0.1:4310", "add_fixture fixture-login login http://127.0.0.1:4311", 'transport: "browser"']) expect(script).toContain(s);
    // The transport is set in plain sight after the call, not hidden behind the auth mode.
    const body = script.slice(script.indexOf("add_fixture() {"), script.indexOf("\n}", script.indexOf("add_fixture() {")));
    expect(body).toContain("tools/add-skill.ts");
    expect(body).not.toContain("transport");
  });

  test("the test job runs a generated plugin's Chrome tests on every run (#129)", () => {
    const job = wf.slice(wf.indexOf("  test:"), wf.indexOf("  smoke:"));
    expect(job).toContain('SITE_CLI_FULL_GENERATED: "1"');
    expect(job).not.toContain("github.event_name");
  });

  test("the workflow runs on pull requests, on main and by hand, and never on a PR branch push", () => {
    const on = wf.slice(wf.indexOf("\non:"), wf.indexOf("\npermissions:"));
    expect(on).toMatch(/push:\n {4}branches: \[main\]/);
    expect(on).toContain("workflow_dispatch:");
    expect(on).toContain("pull_request:");
  });

  test("no workflow stores artifacts (GitHub Free's storage quota blocked every upload in October 2026) and every job has a timeout", () => {
    const files = [join(REPO, ".github/workflows/site-cli-creator.yml")];
    files.push(join(GEN, "starter/plugin/.github/workflows/__PREFIX__ci.yml"), join(GEN, "starter/plugin/.github/workflows/__PREFIX__release.yml"));
    for (const f of files) {
      const text = read(f);
      expect(text).not.toContain("upload-artifact");
      expect(text).not.toContain("download-artifact");
      expect(text).not.toContain("actions: write");
      const on = text.slice(text.indexOf("\non:"), text.indexOf("\npermissions:"));
      expect(on).toMatch(/push:\n {4}branches: \[main\]/);
    }
    const timeouts = (f: string) => Object.fromEntries([..."test smoke docker build".split(" ")].flatMap((job) => {
      const m = read(f).match(new RegExp(`\\n  ${job}:\\n[\\s\\S]*?timeout-minutes: (\\d+)`));
      return m ? [[job, Number(m[1])]] : [];
    }));
    expect(timeouts(files[0])).toEqual({ test: 20, smoke: 15, docker: 15 });
    expect(timeouts(files[1]).test).toBe(15);
    expect(timeouts(files[2]).build).toBe(15);
  });

  test("a plugin's CI checks the version first, and no doc tells an agent to run the Chrome tests of every skill", () => {
    const ci = read(join(GEN, "starter/plugin/.github/workflows/__PREFIX__ci.yml"));
    const at = ["version-check.ts", "name: Install dependencies", "run: bun run test", "browser-tests.ts origin/main .github/workflows/__PREFIX__ci.yml"].map((t) => ci.indexOf(t));
    expect(at).not.toContain(-1);
    expect(at).toEqual(at.toSorted((a, b) => a - b));
    expect(ci.match(/fetch-depth: 0/g)).toHaveLength(2);
    // two PRs, each green, may land a version together that neither ran; a new plugin's first push has no PR
    expect(ci.slice(ci.indexOf("\n  stale-prs:"))).toContain('bun scripts/browser-tests.ts "$BEFORE" .github/workflows/__PREFIX__ci.yml');
    expect(read(join(REPO, "ARCHITECTURE.md"))).not.toContain("120-minute");
    expect(JSON.parse(read(join(GEN, "starter/skill/cli/package.json"))).scripts.test).toBe("SITE_CLI_SKIP_BROWSER=1 bun test");
    expect(read(join(GEN, "SKILL.md"))).not.toMatch(/CI requires every PR's version/);
    for (const f of ["SKILL.md", ...["new", "add-skill", "add-task", "fix", "upgrade", "merge"].map((m) => `reference/${m}.md`)]) expect(read(join(GEN, f)), f).not.toMatch(/(?<!run )bun test(?! \.\/)/);
  });

  test("releases put binaries on a draft release and publish it last", () => {
    for (const f of [join(GEN, "starter/plugin/.github/workflows/__PREFIX__release.yml")]) {
      const text = read(f);
      const draft = text.indexOf("gh release create");
      const upload = text.indexOf("gh release upload");
      const edit = text.indexOf("gh release edit");
      expect(text).toContain("--draft --target \"$GITHUB_SHA\"");
      expect(text).toContain("--generate-notes");
      expect(text).toContain('gh release upload "$TAG" dist/* --clobber');
      // One build job per skill: a skill × target matrix passes GitHub's 256 jobs at 52 skills, and nothing is released (#229).
      expect(text).toMatch(/\n      matrix:\n        skill: [^\n]+\n    defaults:/);
      expect(text).toContain("for target in darwin-arm64 darwin-x64 linux-x64 linux-arm64 windows-x64; do");
      expect(text).toContain("--draft=false");
      expect(draft).toBeGreaterThan(-1);
      expect(upload).toBeGreaterThan(draft);
      expect(edit).toBeGreaterThan(upload);
      expect(text).toContain("needs: [plan, build]");
      expect(text).toContain("needs: [plan, publish]");
      expect(text).toContain("already released");
      expect(text).toContain("without a version bump");
    }
  });
});

// Scaffold with the real tools, copy the fixture, regen: the generated SKILL.md is complete and in range.
describe("generated SKILL.md files", () => {
  test("filled, version-pinned and 45-60 lines after regen", () => {
    const { mkdtempSync, rmSync, symlinkSync } = require("node:fs") as typeof import("node:fs");
    const { tmpdir } = require("node:os") as typeof import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "docs-e2e-"));
    try {
      const run = (args: string[]) => {
        const p = Bun.spawnSync([process.execPath, ...args], { stdout: "pipe", stderr: "pipe" });
        if (!p.success) throw new Error(`${args.join(" ")}: ${p.stderr.toString()}`);
        return JSON.parse(p.stdout.toString());
      };
      const plugin = join(dir, "p");
      run([join(GEN, "tools/new.ts"), "--dir", plugin, "--plugin", "shop", "--repo", "acme/shop-plugin", "--description", "Shop things.", "--maintainer", "acme", "--no-labels", "--skip-checks"]);
      run([join(GEN, "tools/add-skill.ts"), "--dir", plugin, "--skill", "shop", "--origin", "http://127.0.0.1:4310", "--auth", "none", "--daily-check", "on"]);
      const skill = join(plugin, "skills/shop");
      symlinkSync(join(PLUGIN, "node_modules"), join(skill, "cli/node_modules"));
      const { copyExpected } = require(join(GEN, "fixtures/expected/copy.ts"));
      copyExpected("none", join(skill, "cli/src"), { plugin: "shop", skill: "shop", repo: "acme/shop-plugin", generatorVersion: "0.1.0", origin: "http://127.0.0.1:4310" });
      run([join(GEN, "tools/regen.ts"), "--skill-dir", skill]);

      const md = read(join(skill, "SKILL.md"));
      expect(md).not.toMatch(/__[A-Z_]+__/);
      expect(md).toContain("<!-- version: 0.1.0 -->");
      const table = md.slice(md.indexOf("<!-- commands:start -->"), md.indexOf("<!-- commands:end -->"));
      for (const c of ["subscription show", "invoice list", "invoice show", "note add"]) expect(table).toContain(`shop ${c}`);
      expect(table).toMatch(/note add.*\*\*Write\.\*\*/);
      const lines = md.trimEnd().split("\n").length;
      expect(lines).toBeGreaterThanOrEqual(45);
      expect(lines).toBeLessThanOrEqual(60);

      const fb = read(join(plugin, "skills/shop-feedback/SKILL.md"));
      expect(fb).not.toMatch(/__[A-Z_]+__/);
      expect(fb).toContain("gh issue create --repo acme/shop-plugin");
      const deploy = read(join(plugin, "skills/shop-deploy/SKILL.md"));
      expect(deploy).not.toMatch(/__[A-Z_]+__/);
      expect(deploy).toContain("name: shop-deploy");
      expect(deploy).toContain("<!-- version: 0.1.0 -->");
      expect(read(join(skill, "Dockerfile"))).not.toMatch(/__[A-Z_]+__/);
      expect(existsSync(join(skill, "railway.json"))).toBe(false);
      expect(read(join(plugin, "skills/shop-deploy/hosts/railway.md"))).not.toMatch(/__[A-Z_]+__/);
      const readme = read(join(plugin, "README.md"));
      expect(readme).not.toMatch(/__[A-Z_]+__/);
      expect(readme).toContain("@acme");
      // Install commands name the marketplace the repo carries (marketplace name = plugin name).
      expect(readme).toContain("/plugin install shop@shop");
      for (const f of [".claude-plugin/marketplace.json", ".cursor-plugin/marketplace.json", ".github/plugin/marketplace.json"]) {
        expect(JSON.parse(read(join(plugin, f))).name).toBe("shop");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
