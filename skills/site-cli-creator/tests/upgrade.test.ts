// upgrade (SPEC §5, #118): a plugin made with an older Starter code is brought to this one by a three-way
// merge. The base Starter here is a copy of the real one with known changes; the target is the real one.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { generatorVersion, SKILL_ROOT } from "../tools/lib/paths";
import { pickBase } from "../tools/lib/upgrade";
import { runTool, toolPath, type ToolResult } from "./tool";

const NEW = toolPath("new");
const ADD_SKILL = toolPath("add-skill");
const UPGRADE = toolPath("upgrade");
const REAL_STARTER = join(SKILL_ROOT, "starter");
const OLD = "0.0.1";
const LATER = "0.0.2";

let work: string;
/** --starters: <version>/ copies of past Starter code. */
let starters: string;
let base: string;
let later: string;

const run = (tool: string, args: string[], starter: string) => runTool(tool, args, { STARTER_DIR: starter });

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", "-c", "user.email=test@example.com", "-c", "user.name=test", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (!proc.success) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString();
}

function commitAll(dir: string, message: string) {
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", message);
}

/** A repo with everything in `dir` in one commit: what upgrade, which writes into a clean checkout, starts from. */
function initRepo(dir: string) {
  git(dir, "init", "-q");
  commitAll(dir, "plugin");
}

const read = (p: string) => readFileSync(p, "utf8");
const edit = (p: string, from: string, to: string) => {
  const text = read(p);
  if (!text.includes(from)) throw new Error(`${p} has no ${JSON.stringify(from)}`);
  writeFileSync(p, text.replace(from, to));
};

function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === ".git" || e.name === "node_modules") continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(relative(dir, p).split(sep).join("/"));
    }
  };
  walk(dir);
  return out.sort();
}

/** The old Starter code: the real one before the daily drift check, with a file since removed and lines since changed. */
function makeBaseStarter(dir: string) {
  cpSync(REAL_STARTER, dir, { recursive: true, filter: (src) => !src.split(sep).includes("node_modules") });
  rmSync(join(dir, "plugin/.github/workflows/__PREFIX__drift-check.yml"));
  rmSync(join(dir, "plugin/scripts/drift-check.ts"));
  rmSync(join(dir, "plugin/tests/drift-check.test.ts"));
  writeFileSync(join(dir, "plugin/scripts/legacy.ts"), "// a script the Starter code dropped later\n");
  edit(join(dir, "skill/cli/src/runtime/envelope.ts"), "// stdout carries exactly one JSON document", "// stdout carries one JSON document");
  edit(join(dir, "skill/install.sh"), "# Run it once, when the binary is missing", "# Run it when the binary is missing");
  edit(join(dir, "plugin/README.md"), "# __PLUGIN__", "# __PLUGIN__ (old heading)");
  edit(join(dir, "plugin/tests/bump.test.ts"), "import", "// old\nimport");
  edit(join(dir, "plugin/.github/workflows/__PREFIX__ci.yml"), "name: ", "# old\nname: ");
  edit(join(dir, "skill/cli/src/site.ts"), "  dailyCheck: true,", "  dailyCheck: true,\n  oldField: true,");
}

/** A plugin as new + add-skill write it from `starter`, in its own repo (dir) or in plugins/demo of a shared repo (into). */
function makePlugin(where: { dir: string } | { into: string }, starter: string): string {
  const flag = "dir" in where ? ["--dir", where.dir] : ["--into", where.into];
  const made = run(NEW, [...flag, "--plugin", "demo", "--repo", "test-owner/demo", "--description", "Demo plugin", "--maintainer", "test-owner", "--no-labels", "--skip-checks"], starter);
  if (made.code !== 0) throw new Error(`new: ${JSON.stringify(made.out)} ${made.stderr}`);
  const dir = made.out.dir as string;
  for (const [skill, auth] of [["shop", "none"], ["bank", "login"]]) {
    const added = run(ADD_SKILL, ["--dir", dir, "--skill", skill!, "--origin", `https://${skill}.example.com`, "--auth", auth!, "--daily-check", "on"], starter);
    if (added.code !== 0) throw new Error(`add-skill: ${JSON.stringify(added.out)}`);
  }
  return dir;
}

/** Changes fields of the plugin's generated.json. */
function setGenerated(dir: string, fields: Record<string, unknown>) {
  const path = join(dir, "generated.json");
  writeFileSync(path, `${JSON.stringify({ ...JSON.parse(read(path)), ...fields }, null, 2)}\n`);
}

/** Marks the plugin as made with the old generator, as a plugin from before this one would be: with no record of its CLI skills. */
const setGeneratedWith = (dir: string, version: string) => setGenerated(dir, { generatedWith: version, skills: undefined });

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "upgrade-test-"));
  starters = join(work, "starters");
  base = join(starters, OLD);
  makeBaseStarter(base);
  // A later Starter version: the old one with the envelope.ts line already as it is now.
  later = join(starters, LATER);
  cpSync(base, later, { recursive: true });
  edit(join(later, "skill/cli/src/runtime/envelope.ts"), "// stdout carries one JSON document", "// stdout carries exactly one JSON document");
  edit(join(later, "skill/install.sh"), "# Run it when the binary is missing", "# Run it once, when the binary is missing");
  // and a line of its own that the target changes back
  edit(join(later, "skill/cli/src/runtime/envelope.ts"), "Progress goes to stderr.", "Progress goes to stderr (later).");  // and the daily drift check's script, new since OLD (the target has it too)
  cpSync(join(REAL_STARTER, "plugin/scripts/drift-check.ts"), join(later, "plugin/scripts/drift-check.ts"));
}, 60_000);

afterAll(() => rmSync(work, { recursive: true, force: true }));

describe("upgrade, the __SITE__ token (#262)", () => {
  test("renders it as the skill's origin, so a SKILL.md from before it takes the new line, never the bare token", () => {
    const pre = join(work, "pre-site");
    const old = join(pre, OLD);
    cpSync(base, old, { recursive: true });
    const skillMd = join(old, "skill/SKILL.md");
    writeFileSync(skillMd, read(skillMd).replaceAll("__SITE__", "__ORIGIN__"));
    const dir = makePlugin({ dir: join(work, "site-token") }, old);
    setGeneratedWith(dir, OLD);
    initRepo(dir);
    expect(run(UPGRADE, ["--dir", dir, "--starters", pre], REAL_STARTER).code).toBe(0);
    for (const skill of ["shop", "bank"]) {
      const md = read(join(dir, "skills", skill, "SKILL.md"));
      expect(md).not.toContain("__SITE__");
      expect(md).toContain(`is a CLI for https://${skill}.example.com;`);
    }
  }, 60_000);

  test("renders it as site.ts's site, else the site SKILL.md names, so a skill made with --site merges without conflicts (#308)", () => {
    const pre = join(work, "pre-site-record");
    const old = join(pre, OLD);
    cpSync(base, old, { recursive: true });
    // The old Starter's wording differs on the very line that names the site.
    edit(join(old, "skill/SKILL.md"), "`__SKILL__` means that path.", "`__SKILL__` stands for that path.");
    const dir = makePlugin({ dir: join(work, "site-record") }, old);
    const skills = ["web", "legacy"];
    for (const s of skills) {
      const added = run(ADD_SKILL, ["--dir", dir, "--skill", s, "--origin", `https://api.${s}.example.com`, "--site", `https://www.${s}.example.com`, "--auth", "none", "--daily-check", "on"], old);
      expect(added.code, JSON.stringify(added.out)).toBe(0);
    }
    // A skill made by 0.42 to 0.44 has no site line.
    const legacy = join(dir, "skills/legacy/cli/src/site.ts");
    writeFileSync(legacy, read(legacy).replace(/^ *site: .*\n/m, ""));
    setGeneratedWith(dir, OLD);
    initRepo(dir);
    const result = run(UPGRADE, ["--dir", dir, "--starters", pre], REAL_STARTER);
    expect(result.code, JSON.stringify(result.out)).toBe(0);
    for (const s of skills) {
      expect(result.out.conflicts ?? []).not.toContain(`skills/${s}/SKILL.md`);
      const md = read(join(dir, "skills", s, "SKILL.md"));
      expect(md).toContain(`is a CLI for https://www.${s}.example.com; below, \`${s}\` means that path.`);
      expect(md).not.toContain(`api.${s}.example.com`);
      expect(md).not.toContain("<<<<<<<");
    }
  }, 60_000);
});

describe("pickBase", () => {
  test("the version itself when the source has it, else the closest one below it, marked approximate", () => {
    const versions = ["0.9.1", "0.15.0", "0.18.0", "0.21.1"];
    expect(pickBase(versions, "0.15.0")).toEqual({ version: "0.15.0", approximate: false });
    expect(pickBase(versions, "0.17.0")).toEqual({ version: "0.15.0", approximate: true });
    expect(pickBase(versions, "0.2.1")).toBeNull();
  });
});

describe("upgrade, a plugin in its own repo", () => {
  let dir: string;
  let fresh: string;
  let result: ToolResult;
  const siteCode: Record<string, string> = {};

  beforeAll(() => {
    dir = makePlugin({ dir: join(work, "own") }, base);
    setGeneratedWith(dir, OLD);
    // The site's own code, as the Task loop writes it.
    const shop = join(dir, "skills/shop");
    writeFileSync(join(shop, "cli/src/operations/getThing.ts"), "export default {};\n");
    writeFileSync(join(shop, "cli/src/commands/thing-show.ts"), "export default {};\n");
    mkdirSync(join(shop, "captures/thing-show"), { recursive: true });
    writeFileSync(join(shop, "captures/thing-show/index.json"), "{}\n");
    edit(join(shop, "cli/src/site.ts"), "  dailyCheck: true,", "  dailyCheck: false,");
    // The maintainer's own edits to Starter files.
    edit(join(shop, "install.sh"), "#   5. macOS: strip quarantine", "#   5. macOS (plugin edit): strip quarantine");
    edit(join(dir, "README.md"), "# demo (old heading)", "# demo, the plugin's own heading");
    rmSync(join(dir, "tests/bump.test.ts"));
    // A Windows checkout (core.autocrlf): CRLF on a file the plugin never edited.
    const crlf = join(dir, "skills/bank/install.sh");
    writeFileSync(crlf, read(crlf).replace(/\n/g, "\r\n"));
    initRepo(dir);
    for (const f of files(dir)) if (/skills\/[^/]+\/(cli\/src\/(site|registry)\.ts|cli\/src\/(operations|commands)\/|captures\/)/.test(f)) siteCode[f] = read(join(dir, f));

    result = run(UPGRADE, ["--dir", dir, "--starters", starters], REAL_STARTER);
    fresh = makePlugin({ dir: join(work, "fresh") }, REAL_STARTER);
   }, 60_000);

  test("reports what it did and records the new generatedWith", () => {
    expect(result.code).toBe(0);
    expect(result.out).toMatchObject({
      from: OLD,
      to: generatorVersion(),
      bases: { plugin: { version: OLD }, skills: { bank: { version: OLD, from: "generatedWith" }, shop: { version: OLD, from: "generatedWith" } } },
      compare: "https://github.com/hoaj/site-cli-creator/compare/v0.0.1...main",
    });
    expect(JSON.parse(read(join(dir, "generated.json"))).generatedWith).toBe(generatorVersion());
  });

  test("a Starter file the plugin never changed is now the new Starter file, and new ones are added", () => {
    expect(result.out.added).toEqual(expect.arrayContaining([".github/workflows/drift-check.yml", "scripts/drift-check.ts", "tests/drift-check.test.ts"]));
    expect(result.out.updated).toEqual(expect.arrayContaining(["skills/shop/cli/src/runtime/envelope.ts", "skills/bank/install.sh", ".github/workflows/ci.yml"]));
    expect(result.out.newerBases).toEqual({});
    const edited = new Set(["README.md", "skills/shop/install.sh", "generated.json"]);
    let compared = 0;
    for (const f of files(fresh)) {
      if (edited.has(f) || f in siteCode || /\/cli\/src\/(site|registry)\.ts$/.test(f)) continue;
      if (f === "tests/bump.test.ts") continue;
      expect({ f, same: existsSync(join(dir, f)) && read(join(dir, f)) === read(join(fresh, f)) }).toEqual({ f, same: true });
      compared++;
    }
    expect(compared).toBeGreaterThan(100);
  });

  test("the site's own code is byte for byte as it was", () => {
    expect(Object.keys(siteCode).length).toBeGreaterThanOrEqual(7);
    for (const [f, text] of Object.entries(siteCode)) expect({ f, same: read(join(dir, f)) === text }).toEqual({ f, same: true });
    expect(read(join(dir, "skills/shop/cli/src/site.ts"))).toContain("oldField: true");
    expect(result.out.siteTemplateDiff).toContain("-  oldField: true,");
  });

  test("an edit on other lines is merged; an edit on the same lines is a conflict with markers", () => {
    expect(result.out.merged).toContain("skills/shop/install.sh");
    const install = read(join(dir, "skills/shop/install.sh"));
    expect(install).toContain("(plugin edit)");
    expect(install).toContain("# Run it once, when the binary is missing");
    expect(result.out.conflicts).toEqual(["README.md"]);
    const readme = read(join(dir, "README.md"));
    expect(readme).toContain("<<<<<<< demo\n# demo, the plugin's own heading\n||||||| starter v0.0.1\n# demo (old heading)\n=======\n# demo\n>>>>>>> starter v");
  });

  test("a file dropped from the Starter code and one the plugin deleted are only reported", () => {
    expect(result.out.removedFromStarter).toEqual(["scripts/legacy.ts"]);
    expect(existsSync(join(dir, "scripts/legacy.ts"))).toBe(true);
    expect(result.out.deletedInPlugin).toEqual(["tests/bump.test.ts"]);
    expect(existsSync(join(dir, "tests/bump.test.ts"))).toBe(false);
    expect(result.out.workflowsChanged).toBe(true);
  });

  test("a plugin already at this version is up to date, and one with uncommitted changes is refused", () => {
    expect(run(UPGRADE, ["--dir", dir, "--starters", starters], REAL_STARTER).out).toMatchObject({ upToDate: true });
    setGeneratedWith(dir, OLD);
    const dirty = run(UPGRADE, ["--dir", dir, "--starters", starters], REAL_STARTER);
    expect(dirty.code).toBe(1);
    expect(dirty.out.error.message).toContain("uncommitted changes");
   }, 30_000);
});

describe("upgrade, a CLI skill with Starter code newer than the plugin's", () => {
  test("a skill added with a later generator: its record, else every version from generatedWith up, gives each file its base", () => {
    const dir = makePlugin({ dir: join(work, "late") }, base);
    const late = run(ADD_SKILL, ["--dir", dir, "--skill", "late", "--origin", "https://late.example.com", "--auth", "none", "--daily-check", "on"], later);
    expect(late.code).toBe(0);
    // The plugin was made with OLD; "late" came from LATER, with no record (an add-skill from before it kept one), "shop" with one.
    const path = join(dir, "generated.json");
    setGenerated(dir, { generatedWith: OLD, skills: { shop: OLD } });
    edit(join(dir, "skills/late/cli/src/runtime/envelope.ts"), "export const EXIT", "// a plugin edit\nexport const EXIT");
    initRepo(dir);
    const result = run(UPGRADE, ["--dir", dir, "--starters", starters], REAL_STARTER);
    expect(result.code).toBe(0);
    expect(result.out.bases.skills).toMatchObject({ late: { version: OLD, from: "generatedWith" }, shop: { version: OLD, from: "generated.json" } });
    // LATER's install.sh already is the new one: nothing to do, and no conflict from the plugin's older base.
    expect(result.out.updated).toContain("skills/shop/cli/src/runtime/envelope.ts");
    for (const list of ["updated", "merged", "conflicts"]) expect(result.out[list]).not.toContain("skills/late/install.sh");
    // The edited envelope.ts is closest to LATER's: merged from it, and named, with no conflict.
    expect(result.out.newerBases).toEqual({ "skills/late/cli/src/runtime/envelope.ts": LATER });
    expect(result.out.merged).toContain("skills/late/cli/src/runtime/envelope.ts");
    expect(read(join(dir, "skills/late/cli/src/runtime/envelope.ts"))).toContain("// a plugin edit\nexport const EXIT");
    expect(JSON.parse(read(path)).skills).toEqual({ bank: generatorVersion(), late: generatorVersion(), shop: generatorVersion() });
    // late has every Starter file OLD's has: no warning.
    expect(result.out).not.toHaveProperty("warnings");
  }, 60_000);

  test("a skill that took one later Starter fix by hand still gets the other later changes (review)", () => {
    const dir = makePlugin({ dir: join(work, "port") }, base);
    setGeneratedWith(dir, OLD);
    // The hand port: LATER's envelope.ts line, but not LATER's install.sh line.
    edit(join(dir, "skills/shop/cli/src/runtime/envelope.ts"), "// stdout carries one JSON document", "// stdout carries exactly one JSON document");
    initRepo(dir);
    const result = run(UPGRADE, ["--dir", dir, "--starters", starters], REAL_STARTER);
    expect(result.code).toBe(0);
    expect(result.out.updated).toContain("skills/shop/install.sh");
    expect(read(join(dir, "skills/shop/install.sh"))).toContain("# Run it once, when the binary is missing");
    expect(result.out.newerBases).toEqual({});
  }, 60_000);

  test("the daily drift check stops passing every secret, and passes each login skill's by name (#184)", () => {
    const past = join(work, "to-json");
    const old = join(past, OLD);
    cpSync(REAL_STARTER, old, { recursive: true, filter: (src) => !src.split(sep).includes("node_modules") });
    const starterWorkflow = join(old, "plugin/.github/workflows/__PREFIX__drift-check.yml");
    writeFileSync(starterWorkflow, read(starterWorkflow).replace(/^ +# CI sessions:.*$/m, "          SECRETS_JSON: ${{ toJSON(secrets) }}"));
    const dir = makePlugin({ dir: join(work, "wired") }, old);
    setGeneratedWith(dir, OLD);
    initRepo(dir);
    const workflow = join(dir, ".github/workflows/drift-check.yml");
    expect(read(workflow)).toContain("toJSON(secrets) }}");
    const result = run(UPGRADE, ["--dir", dir, "--starters", past], REAL_STARTER);
    expect(result.code).toBe(0);
    expect(result.out.updated).toContain(".github/workflows/drift-check.yml");
    expect(read(workflow)).not.toContain("toJSON(secrets) }}");
    expect(read(workflow)).toBe(read(join(makePlugin({ dir: join(work, "wired-fresh") }, REAL_STARTER), ".github/workflows/drift-check.yml")));
    expect(read(workflow)).toContain("SESSION_DEMO_BANK: ${{ secrets.SESSION_DEMO_BANK }}");
  }, 60_000);

  test("a drift-check workflow add-skill wrote a login skill's lines into is not an edited file (#184)", () => {
    const past = join(work, "wired-past");
    const old = join(past, OLD);
    cpSync(REAL_STARTER, old, { recursive: true, filter: (src) => !src.split(sep).includes("node_modules") });
    const starterWorkflow = join(old, "plugin/.github/workflows/__PREFIX__drift-check.yml");
    edit(starterWorkflow, "timeout-minutes:", "timeout-minutes: 1 #");
    // A Starter code from before the check got SITE_CLI_PROXY: upgrade brings the line (#245).
    writeFileSync(starterWorkflow, read(starterWorkflow).replace(/^ +# A site that blocks the runner's address.*\n.*\n +SITE_CLI_PROXY: .*\n/m, ""));
    const dir = makePlugin({ dir: join(work, "wired-old") }, old);
    setGeneratedWith(dir, OLD);
    initRepo(dir);
    expect(read(join(dir, ".github/workflows/drift-check.yml"))).not.toContain("SITE_CLI_PROXY");
    const result = run(UPGRADE, ["--dir", dir, "--starters", past], REAL_STARTER);
    expect(result.out.updated).toContain(".github/workflows/drift-check.yml");
    expect(read(join(dir, ".github/workflows/drift-check.yml"))).toContain("SESSION_DEMO_BANK: ${{ secrets.SESSION_DEMO_BANK }}");
    expect(read(join(dir, ".github/workflows/drift-check.yml"))).toContain("SITE_CLI_PROXY: ${{ secrets.SITE_CLI_PROXY }}");
  }, 60_000);

  test("session lines the maintainer put elsewhere are not added twice, and lost ones come back (review of #184)", () => {
    const past = join(work, "twice");
    const old = join(past, OLD);
    cpSync(REAL_STARTER, old, { recursive: true, filter: (src) => !src.split(sep).includes("node_modules") });
    const starterWorkflow = join(old, "plugin/.github/workflows/__PREFIX__drift-check.yml");
    writeFileSync(starterWorkflow, read(starterWorkflow).replace(/^ +# CI sessions:.*$/m, "          SECRETS_JSON: ${{ toJSON(secrets) }}"));
    const line = (name: string) => `          ${name}: \${{ secrets.${name} }}\n`;
    const count = (text: string, s: string) => text.split(s).length - 1;

    // As add-skill's warning said, in a workflow from before the marker.
    const dir = makePlugin({ dir: join(work, "twice-own") }, old);
    const workflow = join(dir, ".github/workflows/drift-check.yml");
    edit(workflow, "          RUN_URL:", `${line("SESSION_DEMO_BANK")}${line("ACCOUNT_DEMO_BANK")}          RUN_URL:`);
    setGeneratedWith(dir, OLD);
    initRepo(dir);
    expect(run(UPGRADE, ["--dir", dir, "--starters", past], REAL_STARTER).code).toBe(0);
    for (const name of ["SESSION_DEMO_BANK:", "ACCOUNT_DEMO_BANK:"]) expect(count(read(workflow), `          ${name}`), name).toBe(1);

    // Made with the marker, then the lines were deleted (or the skill became a login skill).
    const lost = makePlugin({ dir: join(work, "twice-lost") }, REAL_STARTER);
    const lostWorkflow = join(lost, ".github/workflows/drift-check.yml");
    writeFileSync(lostWorkflow, read(lostWorkflow).replace(/^ +(SESSION|ACCOUNT)_DEMO_BANK: .*\n/gm, ""));
    setGeneratedWith(lost, OLD);
    initRepo(lost);
    const result = run(UPGRADE, ["--dir", lost, "--starters", past], REAL_STARTER);
    expect(count(read(lostWorkflow), "SESSION_DEMO_BANK:")).toBe(1);
    expect(result.out.warnings).toBeUndefined();

    // No marker left to put them under: said, and the file left as it is.
    const gone = makePlugin({ dir: join(work, "twice-gone") }, REAL_STARTER);
    const goneWorkflow = join(gone, ".github/workflows/drift-check.yml");
    writeFileSync(goneWorkflow, read(goneWorkflow).replace(/^ +# CI sessions:.*\n( +(SESSION|ACCOUNT)_.*\n)*/m, ""));
    cpSync(REAL_STARTER, join(work, "same", OLD), { recursive: true, filter: (src) => !src.split(sep).includes("node_modules") });
    setGeneratedWith(gone, OLD);
    initRepo(gone);
    const text = read(goneWorkflow);
    const said = run(UPGRADE, ["--dir", gone, "--starters", join(work, "same")], REAL_STARTER);
    expect(said.out.warnings).toEqual([expect.stringContaining("SESSION_DEMO_BANK: ${{ secrets.SESSION_DEMO_BANK }}")]);
    expect(read(goneWorkflow)).toBe(text);
  }, 60_000);

  test("add-skill records the Starter version it copied, also when it is not the plugin's generatedWith", () => {
    const dir = makePlugin({ dir: join(work, "record") }, base);
    setGeneratedWith(dir, OLD);
    expect(run(ADD_SKILL, ["--dir", dir, "--skill", "extra", "--origin", "https://extra.example.com", "--auth", "none", "--daily-check", "on"], base).code).toBe(0);
    expect(JSON.parse(read(join(dir, "generated.json")))).toMatchObject({ generatedWith: OLD, skills: { extra: generatorVersion() } });
  }, 60_000);
});

describe("upgrade, a CLI skill with no record (#171)", () => {
  /** OLD's Starter code without the skill Dockerfile, which LATER's and this one have. */
  let noDockerfile: string;
  beforeAll(() => {
    noDockerfile = join(work, "no-dockerfile");
    cpSync(base, noDockerfile, { recursive: true });
    rmSync(join(noDockerfile, "skill/Dockerfile"));
  });

  /** A plugin made from `starter`, with generatedWith `at` and a shop skill copied from Starter code before the skill Dockerfile, with no record (an add-skill from before 0.23.0). */
  function withOldSkill(name: string, starter: string, at: string): string {
    const dir = makePlugin({ dir: join(work, name) }, starter);
    setGeneratedWith(dir, at);
    rmSync(join(dir, "skills/shop"), { recursive: true });
    const shop = run(ADD_SKILL, ["--dir", dir, "--skill", "shop", "--origin", "https://shop.example.com", "--auth", "none", "--daily-check", "on"], noDockerfile);
    expect(shop.code).toBe(0);
    setGenerated(dir, { skills: undefined });
    return dir;
  }

  /** The one warning upgrade gives for skills/shop lacking its Dockerfile. */
  function expectShopWarning(warnings: unknown) {
    expect(warnings).toEqual([expect.stringContaining("skills/shop/Dockerfile")]);
    const [text] = warnings as string[];
    for (const part of ["0.23.0", "skills.shop", "run upgrade again"]) expect(text).toContain(part);
  }

  test("added by a generator before 0.23.0 after an upgrade moved generatedWith past it: a warning names it, and no version below generatedWith is read", () => {
    // OLD's folder is empty, as a tag upgrade must never ask for: reading it would fail.
    const past = join(work, "norecord-later-starters");
    mkdirSync(join(past, OLD), { recursive: true });
    cpSync(later, join(past, LATER), { recursive: true });
    const dir = withOldSkill("norecord-later", later, LATER);
    initRepo(dir);
    const result = run(UPGRADE, ["--dir", dir, "--starters", past], REAL_STARTER);
    expect(result.code).toBe(0);
    expect(result.out.bases.skills).toEqual({ shop: { version: LATER, from: "generatedWith" }, bank: { version: LATER, from: "generatedWith" } });
    expect(result.out.compare).toBe("https://github.com/hoaj/site-cli-creator/compare/v0.0.2...main");
    expectShopWarning(result.out.warnings);
    expect(existsSync(join(dir, "skills/shop/Dockerfile"))).toBe(false);
    expect(JSON.parse(read(join(dir, "generated.json"))).skills).toEqual({ bank: generatorVersion(), shop: generatorVersion() });
  }, 60_000);

  test("added by a generator before 0.23.0 to a plugin already at this version: up to date, with a warning that names it", () => {
    const dir = withOldSkill("norecord-current", REAL_STARTER, generatorVersion());
    initRepo(dir);
    const result = run(UPGRADE, ["--dir", dir, "--starters", starters], REAL_STARTER);
    expect(result.code).toBe(0);
    expect(result.out.upToDate).toBe(true);
    expectShopWarning(result.out.warnings);
    expect(git(dir, "status", "--porcelain")).toBe("");
  }, 60_000);

  test("add-skill records every skill, so a plugin made with this version is up to date after the Task loop edited its SKILL.md (review)", () => {
    const dir = makePlugin({ dir: join(work, "norecord-edited") }, REAL_STARTER);
    expect(JSON.parse(read(join(dir, "generated.json"))).skills).toEqual({ bank: generatorVersion(), shop: generatorVersion() });
    // As regen writes a Task's row.
    edit(join(dir, "skills/shop/SKILL.md"), "|---|---|---|\n", "|---|---|---|\n| `thing show` | `--id` | shows a thing |\n");
    edit(join(dir, "skills/shop/cli/src/runtime/envelope.ts"), "export const EXIT", "// a plugin edit\nexport const EXIT");
    initRepo(dir);
    const result = run(UPGRADE, ["--dir", dir, "--starters", starters], REAL_STARTER);
    expect(result.out).toMatchObject({ upToDate: true });
    expect(result.out).not.toHaveProperty("warnings");
  }, 60_000);

  test("copied at an older generatedWith: a file the skill deleted stays deleted, with the warning, one it edited is the floor's and not addedInBoth, an edit is not a hand port, and compare starts at generatedWith (review)", () => {
    // OLD's Starter code has no skill Dockerfile; LATER's and this one have it.
    const past = join(work, "norecord-deleted-starters");
    cpSync(noDockerfile, join(past, OLD), { recursive: true });
    cpSync(later, join(past, LATER), { recursive: true });
    const dir = makePlugin({ dir: join(work, "norecord-deleted") }, later);
    setGeneratedWith(dir, LATER);
    rmSync(join(dir, "skills/shop/Dockerfile"));
    edit(join(dir, "skills/bank/Dockerfile"), "WORKDIR /src/cli", "# a plugin edit\nWORKDIR /src/cli");
    edit(join(dir, "skills/shop/cli/src/runtime/envelope.ts"), "export const EXIT", "// a plugin edit\nexport const EXIT");
    initRepo(dir);
    const result = run(UPGRADE, ["--dir", dir, "--starters", past], REAL_STARTER);
    expect(result.code).toBe(0);
    expect(result.out.bases.skills.shop).toEqual({ version: LATER, from: "generatedWith" });
    expect(result.out.compare).toBe("https://github.com/hoaj/site-cli-creator/compare/v0.0.2...main");
    expect(result.out.added).not.toContain("skills/shop/Dockerfile");
    expect(existsSync(join(dir, "skills/shop/Dockerfile"))).toBe(false);
    // Deleted by the plugin or never copied: the warning cannot tell, and names it.
    expectShopWarning(result.out.warnings);
    // The floor (LATER) has the Dockerfile: the plugin's edit holds every Starter change.
    expect(result.out.addedInBoth).toEqual([]);
    expect(read(join(dir, "skills/bank/Dockerfile"))).toContain("# a plugin edit\n");
    expect(result.out.newerBases).toEqual({});
    expect(result.out.merged).toContain("skills/shop/cli/src/runtime/envelope.ts");
  }, 60_000);
});

describe("upgrade, binary files and file modes (review)", () => {
  test("a binary file changed on both sides is a binaryConflict, and a Starter change of only the executable bit reaches the plugin", () => {
    const edge = join(work, "edge");
    const oldStarter = join(edge, "starters", OLD);
    cpSync(base, oldStarter, { recursive: true });
    mkdirSync(join(oldStarter, "plugin/assets"), { recursive: true });
    writeFileSync(join(oldStarter, "plugin/assets/logo.bin"), Buffer.from([0, 1, 2, 3]));
    const target = join(edge, "target");
    cpSync(REAL_STARTER, target, { recursive: true, filter: (src) => !src.split(sep).includes("node_modules") });
    mkdirSync(join(target, "plugin/assets"), { recursive: true });
    writeFileSync(join(target, "plugin/assets/logo.bin"), Buffer.from([0, 9, 9, 9]));
    chmodSync(join(target, "plugin/scripts/run.ts"), 0o755);
    expect(statSync(join(oldStarter, "plugin/scripts/run.ts")).mode & 0o111).toBe(0);
    const dir = makePlugin({ dir: join(edge, "plugin") }, oldStarter);
    setGeneratedWith(dir, OLD);
    writeFileSync(join(dir, "assets/logo.bin"), Buffer.from([0, 5, 5, 5]));
    initRepo(dir);
    const result = run(UPGRADE, ["--dir", dir, "--starters", join(edge, "starters")], target);
    expect(result.code).toBe(0);
    expect(result.out.binaryConflicts).toEqual(["assets/logo.bin"]);
    expect(result.out.conflicts).not.toContain("assets/logo.bin");
    expect([...readFileSync(join(dir, "assets/logo.bin"))]).toEqual([0, 5, 5, 5]);
    expect(statSync(join(dir, "scripts/run.ts")).mode & 0o111).toBe(0o111);
  }, 60_000);
});

describe("upgrade, a Starter change of the executable bit (#173)", () => {
  const bits = (p: string) => statSync(p).mode & 0o111;

  test("is applied on every path when the plugin kept its base's bit, compared with that base, and a change of only the bit is listed in updated", () => {
    const root = join(work, "mode");
    const past = join(root, "starters");
    cpSync(base, join(past, OLD), { recursive: true });
    cpSync(later, join(past, LATER), { recursive: true });
    // A binary file the plugin replaces, which the Starter code changes and makes executable.
    mkdirSync(join(past, OLD, "plugin/assets"), { recursive: true });
    writeFileSync(join(past, OLD, "plugin/assets/logo.bin"), Buffer.from([0, 1, 2, 3]));
    // LATER made envelope.ts executable; the target takes that back.
    chmodSync(join(past, LATER, "skill/cli/src/runtime/envelope.ts"), 0o755);
    const target = join(root, "target");
    cpSync(REAL_STARTER, target, { recursive: true, filter: (src) => !src.split(sep).includes("node_modules") });
    mkdirSync(join(target, "plugin/assets"), { recursive: true });
    writeFileSync(join(target, "plugin/assets/logo.bin"), Buffer.from([0, 9, 9, 9]));
    chmodSync(join(target, "plugin/assets/logo.bin"), 0o755);
    chmodSync(join(target, "plugin/scripts/run.ts"), 0o755); // the bit is all that changes
    chmodSync(join(target, "skill/install.sh"), 0o644);

    const dir = makePlugin({ dir: join(root, "plugin") }, join(past, OLD));
    setGeneratedWith(dir, OLD);
    writeFileSync(join(dir, "assets/logo.bin"), Buffer.from([0, 5, 5, 5]));
    // shop's install.sh holds LATER's line by hand, which is the target's, and an edit of the plugin's own.
    const install = join(dir, "skills/shop/install.sh");
    edit(install, "# Run it when the binary is missing", "# Run it once, when the binary is missing");
    edit(install, "#   5. macOS: strip quarantine", "#   5. macOS (plugin edit): strip quarantine");
    // shop's envelope.ts is LATER's copy, bit included: the plugin took that version by hand.
    const envelope = join(dir, "skills/shop/cli/src/runtime/envelope.ts");
    writeFileSync(envelope, read(join(past, LATER, "skill/cli/src/runtime/envelope.ts")));
    chmodSync(envelope, 0o755);
    initRepo(dir);

    const result = run(UPGRADE, ["--dir", dir, "--starters", past], target);
    expect(result.code).toBe(0);
    // Equal to the target but for the bit: applied and listed.
    expect(bits(join(dir, "scripts/run.ts"))).toBe(0o111);
    expect(result.out.updated).toContain("scripts/run.ts");
    // The plugin's edit already holds every Starter change to the text: the bit is applied and listed.
    expect(result.out.newerBases).toEqual({ "skills/shop/install.sh": LATER });
    expect(read(install)).toContain("(plugin edit)");
    expect(bits(install)).toBe(0);
    expect(result.out.updated).toContain("skills/shop/install.sh");
    // A binary conflict keeps the plugin's content and takes the bit.
    expect(result.out.binaryConflicts).toEqual(["assets/logo.bin"]);
    expect([...readFileSync(join(dir, "assets/logo.bin"))]).toEqual([0, 5, 5, 5]);
    expect(bits(join(dir, "assets/logo.bin"))).toBe(0o111);
    // Compared with the version the file equals (LATER), not the floor's (OLD).
    expect(result.out.updated).toContain("skills/shop/cli/src/runtime/envelope.ts");
    expect(bits(envelope)).toBe(0);
    // Never edited in the plugin: content and bit both taken.
    expect(bits(join(dir, "skills/bank/install.sh"))).toBe(0);
  }, 60_000);

  test("a bit the plugin changed itself stays", () => {
    const root = join(work, "mode-own");
    const target = join(root, "target");
    cpSync(REAL_STARTER, target, { recursive: true, filter: (src) => !src.split(sep).includes("node_modules") });
    chmodSync(join(target, "plugin/scripts/run.ts"), 0o755);
    chmodSync(join(target, "skill/install.sh"), 0o644);
    const dir = makePlugin({ dir: join(root, "plugin") }, base);
    setGeneratedWith(dir, OLD);
    // Bits equal to neither the base's nor the target's.
    chmodSync(join(dir, "scripts/run.ts"), 0o700);
    chmodSync(join(dir, "skills/shop/install.sh"), 0o744);
    initRepo(dir);
    const result = run(UPGRADE, ["--dir", dir, "--starters", starters], target);
    expect(result.code).toBe(0);
    expect(statSync(join(dir, "scripts/run.ts")).mode & 0o777).toBe(0o700);
    expect(result.out.updated).not.toContain("scripts/run.ts");
    expect(statSync(join(dir, "skills/shop/install.sh")).mode & 0o777).toBe(0o744);
  }, 60_000);
});

describe("upgrade, a file both the plugin and a newer Starter added (#174)", () => {
  test("is listed in addedInBoth and left as it was, never merged against an empty base; one equal to the new Starter file is in no list", () => {
    const root = join(work, "both");
    // Only OLD, which has no drift check: the plugin's copy of drift-check.ts has no past Starter version to merge from.
    const past = join(root, "starters");
    cpSync(base, join(past, OLD), { recursive: true });
    const target = join(root, "target");
    cpSync(REAL_STARTER, target, { recursive: true, filter: (src) => !src.split(sep).includes("node_modules") });
    mkdirSync(join(target, "plugin/assets"), { recursive: true });
    writeFileSync(join(target, "plugin/assets/logo.bin"), Buffer.from([0, 9, 9, 9]));
    const dir = makePlugin({ dir: join(root, "plugin") }, join(past, OLD));
    setGeneratedWith(dir, OLD);
    // Copied by hand from a later Starter, then edited; a binary of the plugin's own at a path the Starter now uses.
    const script = join(dir, "scripts/drift-check.ts");
    writeFileSync(script, `// the plugin's own copy\n${read(join(REAL_STARTER, "plugin/scripts/drift-check.ts"))}`);
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "assets/logo.bin"), Buffer.from([0, 5, 5, 5]));
    // Equal to the new Starter file, content and bit: nothing to do.
    const test = join(dir, "tests/drift-check.test.ts");
    cpSync(join(REAL_STARTER, "plugin/tests/drift-check.test.ts"), test);
    initRepo(dir);
    const before = read(script);

    const result = run(UPGRADE, ["--dir", dir, "--starters", past], target);
    expect(result.code).toBe(0);
    expect(result.out.addedInBoth).toEqual(["assets/logo.bin", "scripts/drift-check.ts"]);
    for (const list of ["added", "updated", "merged", "conflicts", "binaryConflicts"]) {
      for (const f of ["assets/logo.bin", "scripts/drift-check.ts", "tests/drift-check.test.ts"]) expect({ list, f, in: result.out[list].includes(f) }).toEqual({ list, f, in: false });
    }
    expect(read(script)).toBe(before);
    expect([...readFileSync(join(dir, "assets/logo.bin"))]).toEqual([0, 5, 5, 5]);
    expect(read(test)).toBe(read(join(REAL_STARTER, "plugin/tests/drift-check.test.ts")));
  }, 60_000);

  test("a file a past version after the floor added is judged by the floor's render: a copy of the plugin's own is addedInBoth, also when that version's equals the new one, and a copy equal to that version's is updated (cold read)", () => {
    const root = join(work, "both-later");
    // OLD, the floor, lacks all three; LATER adds drift-check.ts as it is now, drift-check.test.ts as it was then, and extra.ts.
    const past = join(root, "starters");
    cpSync(base, join(past, OLD), { recursive: true });
    cpSync(later, join(past, LATER), { recursive: true });
    const laterTest = join(past, LATER, "plugin/tests/drift-check.test.ts");
    writeFileSync(laterTest, `// as LATER had it\n${read(join(REAL_STARTER, "plugin/tests/drift-check.test.ts"))}`);
    writeFileSync(join(past, LATER, "plugin/scripts/extra.ts"), "// v1\nexport const a = 1;\n");
    const target = join(root, "target");
    cpSync(REAL_STARTER, target, { recursive: true, filter: (src) => !src.split(sep).includes("node_modules") });
    writeFileSync(join(target, "plugin/scripts/extra.ts"), "// v2\nexport const a = 1;\n");
    const dir = makePlugin({ dir: join(root, "plugin") }, join(past, OLD));
    setGeneratedWith(dir, OLD);
    // The plugin's own drift-check.ts: closest to LATER's, which already is the new one.
    const script = join(dir, "scripts/drift-check.ts");
    writeFileSync(script, `// the plugin's own copy\n${read(join(REAL_STARTER, "plugin/scripts/drift-check.ts"))}`);
    // extra.ts as LATER's plus a line: never merged against LATER's, which the plugin may not have started from.
    const extra = join(dir, "scripts/extra.ts");
    writeFileSync(extra, "// v1\nexport const a = 1;\nexport const mine = 2;\n");
    // LATER's drift-check.test.ts as it was (a hand port of that version): that Starter file, taken to the new one.
    const test = join(dir, "tests/drift-check.test.ts");
    cpSync(laterTest, test);
    initRepo(dir);
    const before = { script: read(script), extra: read(extra) };

    const result = run(UPGRADE, ["--dir", dir, "--starters", past], target);
    expect(result.code).toBe(0);
    expect(result.out.addedInBoth).toEqual(["scripts/drift-check.ts", "scripts/extra.ts"]);
    for (const list of ["added", "updated", "merged", "conflicts", "binaryConflicts"]) {
      for (const f of ["scripts/drift-check.ts", "scripts/extra.ts"]) expect({ list, f, in: result.out[list].includes(f) }).toEqual({ list, f, in: false });
    }
    expect(read(script)).toBe(before.script);
    expect(read(extra)).toBe(before.extra);
    expect(result.out.updated).toContain("tests/drift-check.test.ts");
    expect(read(test)).toBe(read(join(REAL_STARTER, "plugin/tests/drift-check.test.ts")));
    expect(result.out.newerBases).toEqual({});
  }, 60_000);
});

describe("upgrade, a plugin in a shared repo", () => {
  test("merges the workflows at the repo root and never adds the daily drift check", () => {
    const root = join(work, "shared");
    mkdirSync(join(root, ".claude-plugin"), { recursive: true });
    writeFileSync(join(root, ".claude-plugin/marketplace.json"), JSON.stringify({ name: "hoaj", owner: { name: "test-owner" }, plugins: [] }));
    const dir = makePlugin({ into: root }, base);
    setGeneratedWith(dir, OLD);
    initRepo(root);
    const result = run(UPGRADE, ["--dir", dir, "--starters", starters], REAL_STARTER);
    expect(result.code).toBe(0);
    expect(result.out.updated).toEqual(expect.arrayContaining([".github/workflows/demo-ci.yml", "plugins/demo/skills/shop/cli/src/runtime/envelope.ts"]));
    expect(result.out.added).toEqual([]);
    expect(existsSync(join(root, ".github/workflows/demo-drift-check.yml"))).toBe(false);
    expect(result.out.removedFromStarter).toEqual(["plugins/demo/scripts/legacy.ts"]);
   }, 60_000);

  test("fills __PREFIX__ and __PLUGIN_DIR__ from generated.json, as add-skill does, not from the plugin's name (#172)", () => {
    const root = join(work, "shared-renamed");
    mkdirSync(join(root, ".claude-plugin"), { recursive: true });
    writeFileSync(join(root, ".claude-plugin/marketplace.json"), JSON.stringify({ name: "hoaj", owner: { name: "test-owner" }, plugins: [] }));
    const dir = makePlugin({ into: root }, base);
    setGeneratedWith(dir, OLD);
    // Renamed after new: its folder, tags and workflows keep the old name, as generated.json records.
    edit(join(dir, ".claude-plugin/plugin.json"), '"name": "demo"', '"name": "renamed"');
    for (const suffix of ["feedback", "deploy"]) renameSync(join(dir, `skills/demo-${suffix}`), join(dir, `skills/renamed-${suffix}`));
    initRepo(root);
    const result = run(UPGRADE, ["--dir", dir, "--starters", starters], REAL_STARTER);
    expect(result.code).toBe(0);
    // Merged, not added beside it or reported as deleted (its comment still names the plugin the old way).
    expect(result.out.added).toEqual([]);
    expect(result.out.deletedInPlugin).toEqual([]);
    expect(result.out.merged).toContain(".github/workflows/demo-ci.yml");
    expect(readdirSync(join(root, ".github/workflows")).sort()).toEqual(["demo-ci.yml", "demo-release.yml"]);
    expect(read(join(root, ".github/workflows/demo-ci.yml"))).toContain("PLUGIN_DIR: plugins/demo\n");
    expect(read(join(dir, "skills/shop/install.sh"))).toContain('TAG_PREFIX="demo-v"');
  }, 60_000);

  test("refuses a tagPrefix that is not v or <plugin>-v, as add-skill does (#172)", () => {
    const root = join(work, "shared-bad-prefix");
    mkdirSync(join(root, ".claude-plugin"), { recursive: true });
    writeFileSync(join(root, ".claude-plugin/marketplace.json"), JSON.stringify({ name: "hoaj", owner: { name: "test-owner" }, plugins: [] }));
    const dir = makePlugin({ into: root }, base);
    setGenerated(dir, { generatedWith: OLD, tagPrefix: "Demo_v1" });
    initRepo(root);
    const result = run(UPGRADE, ["--dir", dir, "--starters", starters], REAL_STARTER);
    expect(result.code).toBe(1);
    expect(result.out.error.message).toContain("tagPrefix");
  }, 60_000);
});

// The generator's merge procedure (AGENTS.md) tags its versions for upgrade; the script lives at the repo root, not in the plugin's skills/.
const VERSION_TAGS = join(SKILL_ROOT, "../../.github/scripts/version-tags.sh");

describe.skipIf(!existsSync(VERSION_TAGS))("version-tags.sh (the generator's tags for upgrade)", () => {
  test("lists each untagged version at its first commit on main's first-parent history, never a branch's own", () => {
    const repo = join(work, "tags-repo");
    mkdirSync(join(repo, ".claude-plugin"), { recursive: true });
    const bump = (version: string, message: string) => {
      writeFileSync(join(repo, ".claude-plugin/plugin.json"), JSON.stringify({ name: "g", version }));
      commitAll(repo, message);
      return git(repo, "rev-parse", "HEAD").trim();
    };
    git(repo, "init", "-q", "-b", "main");
    bump("0.1.0", "first");
    git(repo, "tag", "v0.1.0");
    writeFileSync(join(repo, "notes.md"), "docs only\n");
    commitAll(repo, "docs, same version");
    git(repo, "switch", "-qc", "feature");
    bump("0.1.5", "a branch's own step");
    bump("0.2.0", "the branch's version");
    git(repo, "switch", "-q", "main");
    git(repo, "merge", "-q", "--no-ff", "feature", "-m", "merge feature");
    const merge = git(repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(repo, "notes.md"), "later docs\n");
    commitAll(repo, "docs, still 0.2.0");
    const proc = Bun.spawnSync(["bash", VERSION_TAGS, "main"], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    expect(proc.stderr.toString()).toBe("");
    expect(proc.stdout.toString()).toBe(`v0.2.0 ${merge}\n`);
  });

  const tagsRepo = (name: string) => {
    const repo = join(work, name);
    mkdirSync(join(repo, ".claude-plugin"), { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    const commit = (manifest: string, message: string) => {
      writeFileSync(join(repo, ".claude-plugin/plugin.json"), manifest);
      commitAll(repo, message);
      return git(repo, "rev-parse", "HEAD").trim();
    };
    return { repo, commit, bump: (version: string) => commit(JSON.stringify({ name: "g", version }), version) };
  };
  const versionTags = (cwd: string) => Bun.spawnSync(["bash", VERSION_TAGS, "main"], { cwd, stdout: "pipe", stderr: "pipe" });

  test("a commit whose manifest does not parse is skipped, and later versions are still listed (#175)", () => {
    const { repo, commit, bump } = tagsRepo("tags-malformed");
    bump("0.1.0");
    git(repo, "tag", "v0.1.0");
    commit('{ "name": "g", "version": ', "a broken manifest");
    const later = bump("0.2.0");
    const proc = versionTags(repo);
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString()).toBe(`v0.2.0 ${later}\n`);
  });

  test("with an origin, the remote's tags count and a local-only tag is ignored (#181)", () => {
    const { repo, bump } = tagsRepo("tags-remote");
    bump("0.1.0");
    git(repo, "tag", "v0.1.0");
    const second = bump("0.2.0");
    const third = bump("0.3.0");
    const clone = join(work, "tags-clone");
    git(work, "clone", "-q", repo, clone);
    git(clone, "tag", "v0.2.0"); // only in the clone: GitHub (the origin) still lacks it
    git(repo, "tag", "v0.3.0", third); // only on the origin: pushed after this clone was made
    const proc = versionTags(clone);
    expect(proc.stderr.toString()).toBe("");
    expect(proc.stdout.toString()).toBe(`v0.2.0 ${second}\n`);
  });

  test("a ref that does not exist stops the script instead of reading as every version tagged", () => {
    const { repo, bump } = tagsRepo("tags-bad-ref");
    bump("0.1.0");
    const proc = Bun.spawnSync(["bash", VERSION_TAGS, "no-such-ref"], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).not.toBe(0);
    expect(proc.stdout.toString()).toBe("");
  });
});

describe("upgrade, review round 2", () => {
  test("an edited file whose closest base already is the target is named in newerBases, not left out of every list", () => {
    const dir = makePlugin({ dir: join(work, "r2-skip") }, base);
    setGeneratedWith(dir, OLD);
    // LATER's install.sh line by hand (LATER's file equals the target's), plus an edit of the plugin's own.
    const install = join(dir, "skills/shop/install.sh");
    edit(install, "# Run it when the binary is missing", "# Run it once, when the binary is missing");
    edit(install, "#   5. macOS: strip quarantine", "#   5. macOS (plugin edit): strip quarantine");
    initRepo(dir);
    const result = run(UPGRADE, ["--dir", dir, "--starters", starters], REAL_STARTER);
    expect(result.code).toBe(0);
    expect(result.out.newerBases).toEqual({ "skills/shop/install.sh": LATER });
    expect(read(install)).toContain("(plugin edit)");
  }, 60_000);

  test("a plugin already at this version merges only the skill a record holds back, and ignores a record for a skill it no longer has", () => {
    const dir = makePlugin({ dir: join(work, "r2-current") }, REAL_STARTER);
    setGenerated(dir, { skills: { shop: OLD, gone: OLD } });
    // shop's Starter code is OLD's; the plugin's own files and bank are this version's, with an edit.
    rmSync(join(dir, "skills/shop"), { recursive: true });
    const shop = run(ADD_SKILL, ["--dir", dir, "--skill", "shop", "--origin", "https://shop.example.com", "--auth", "none", "--daily-check", "on"], base);
    expect(shop.code).toBe(0);
    setGenerated(dir, { skills: { shop: OLD, gone: OLD } });
    edit(join(dir, "README.md"), "# demo", "# demo (plugin edit)");
    initRepo(dir);
    const result = run(UPGRADE, ["--dir", dir, "--starters", starters], REAL_STARTER);
    expect(result.code).toBe(0);
    expect(result.out.bases.plugin).toEqual({ version: generatorVersion() });
    expect(Object.keys(result.out.bases.skills).sort()).toEqual(["bank", "shop"]);
    const touched = [...result.out.added, ...result.out.updated, ...result.out.merged, ...result.out.conflicts];
    expect(touched.length).toBeGreaterThan(0);
    expect(touched.every((f: string) => f.startsWith("skills/shop/"))).toBe(true);
    expect(read(join(dir, "README.md"))).toContain("# demo (plugin edit)");
  }, 60_000);

  test("each CLI skill's site.ts generatedWith moves to the new version; nothing else in site.ts changes", () => {
    const dir = makePlugin({ dir: join(work, "r2-site") }, base);
    setGeneratedWith(dir, OLD);
    const site = join(dir, "skills/shop/cli/src/site.ts");
    edit(site, /generatedWith: "[^"]*"/.exec(read(site))![0], `generatedWith: "${OLD}"`);
    const before = read(site);
    initRepo(dir);
    expect(run(UPGRADE, ["--dir", dir, "--starters", starters], REAL_STARTER).code).toBe(0);
    expect(read(site)).toBe(before.replace(`generatedWith: "${OLD}"`, `generatedWith: "${generatorVersion()}"`));
  }, 60_000);
});
