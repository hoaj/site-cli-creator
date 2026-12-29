// How the Starter code becomes a plugin's files: shared by new and add-skill, which write a plugin,
// and by upgrade, which renders two Starter versions the same way to merge between them (SPEC §5).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { accountName, secretLine, secretName } from "../../starter/plugin/scripts/drift-check";
import { fail } from "./output";
import { setPackageVersion, setSiteVersion, setSkillMdVersion } from "./scaffold";
import { copyTemplate, type Layout, type Tokens } from "./template";

export const WORKFLOWS = ".github/workflows";
/**
 * The daily drift check (SPEC §10), as Starter paths: only a plugin in its own repo gets it, since a shared repo
 * of plugins schedules its own and two would file every Drift twice.
 */
export const DRIFT_CHECK = { workflow: "__PREFIX__drift-check.yml", files: ["scripts/drift-check.ts", "tests/drift-check.test.ts"] };

/**
 * Copies starter/plugin into the plugin's folder `dir` and its workflows into `<root>/.github/workflows`,
 * leaving out the daily drift check in a shared repo, then the Feedback and Deploy skills into
 * `skills/<plugin>-feedback` and `skills/<plugin>-deploy` with `version` in their SKILL.md. A Starter
 * without one of those folders skips it. Returns the written paths relative to `root`.
 */
export function copyPluginStarter(starter: string, root: string, dir: string, tokens: Tokens, layout: Layout, version: string): string[] {
  const inPlugin = (rel: string) => relative(root, join(dir, rel));
  const pluginStarter = join(starter, "plugin");
  const repoSchedulesItsOwn = layout === "shared"; // a shared repo runs its own daily check: no drift-check here
  const files = copyTemplate(pluginStarter, dir, tokens, {
    layout,
    skip: (rel) => rel === WORKFLOWS || (repoSchedulesItsOwn && DRIFT_CHECK.files.includes(rel)),
  }).map(inPlugin);
  const workflowStarter = join(pluginStarter, WORKFLOWS);
  if (existsSync(workflowStarter)) {
    const skip = (rel: string) => repoSchedulesItsOwn && rel === DRIFT_CHECK.workflow;
    files.push(...copyTemplate(workflowStarter, join(root, WORKFLOWS), tokens, { layout, skip }).map((f) => join(WORKFLOWS, f)));
  }
  for (const suffix of ["feedback", "deploy"]) {
    const starterSkill = join(starter, suffix);
    if (!existsSync(starterSkill)) continue;
    const rel = join("skills", `${tokens.PLUGIN}-${suffix}`);
    files.push(...copyTemplate(starterSkill, join(dir, rel), tokens, { layout }).map((f) => inPlugin(join(rel, f))));
    const skillMd = join(dir, rel, "SKILL.md");
    if (existsSync(skillMd)) setSkillMdVersion(skillMd, version);
  }
  return files;
}

/** The line in drift-check.yml below which each login skill's secrets are passed, one line each, and those lines. */
const CI_SESSIONS = /^( *)# CI sessions:.*\n((?: *(?:SESSION|ACCOUNT)_\w+: .*\n)*)/m;

/** The lines that pass a login skill's CI session, and its account, to the daily drift check. */
export const sessionEnv = (plugin: string, skill: string): string[] => [accountName, secretName].map((name) => secretLine(name({ plugin, skill })));

/** The drift-check workflow of a plugin in its own repo (a shared repo has none). */
export const DRIFT_CHECK_FILE = `${WORKFLOWS}/${DRIFT_CHECK.workflow.replace("__PREFIX__", "")}`;

/** What to do about session lines wireSessions could not place. */
export const unwiredSessions = (lines: string[]) =>
  `${DRIFT_CHECK_FILE} has no "# CI sessions:" line, so the daily check does not get a login skill's session: add ${lines.map((l) => `\`${l}\``).join(" and ")} to the env of its "Check every CLI skill" step, beside GH_TOKEN`;

/** The session lines a plugin's drift-check workflow has below CI_SESSIONS. */
export function wiredSessions(root: string): string[] {
  const path = join(root, DRIFT_CHECK_FILE);
  const lines = existsSync(path) ? CI_SESSIONS.exec(readFileSync(path, "utf8"))?.[2] : undefined;
  return (lines ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
}

/**
 * Adds session lines to the drift-check workflow, sorted among those below CI_SESSIONS, leaving out a variable the file
 * sets anywhere: a key twice is a workflow GitHub refuses. False when one has nowhere to go: the workflow has no
 * CI_SESSIONS line. A repo without the workflow has nothing to pass them to.
 */
export function wireSessions(root: string, lines: string[]): boolean {
  const path = join(root, DRIFT_CHECK_FILE);
  if (!existsSync(path)) return true;
  const text = readFileSync(path, "utf8");
  const missing = lines.filter((l) => !new RegExp(`^ *${l.split(":")[0]}:`, "m").test(text));
  if (missing.length === 0) return true;
  const found = CI_SESSIONS.exec(text);
  if (!found) return false;
  const [block, indent, there] = found as unknown as [string, string, string];
  const all = [...there.split("\n").map((l) => l.trim()).filter(Boolean), ...missing].sort();
  const marker = block.slice(0, block.length - there.length);
  writeFileSync(path, text.replace(block, () => marker + all.map((l) => `${indent}${l}\n`).join("")));
  return true;
}

/**
 * Copies starter/skill into `skillDir`, keeping the blocks of the skill's auth (`tokens.AUTH`), and sets the plugin
 * `version` in its three pins (SKILL.md, cli/package.json, site.ts), plus a `.gitignore` holding `bin/` when the Starter
 * has none. Returns the written paths relative to `skillDir`.
 */
export function copySkillStarter(skillStarter: string, skillDir: string, tokens: Tokens, layout: Layout, version: string): string[] {
  const auth = tokens.AUTH;
  if (auth !== "login" && auth !== "none") fail(`a CLI skill's auth must be login or none, got "${auth}"`);
  const files = copyTemplate(skillStarter, skillDir, tokens, { layout, auth });
  const pins: [string, (path: string, version: string) => void][] = [
    ["SKILL.md", setSkillMdVersion],
    ["cli/package.json", setPackageVersion],
    ["cli/src/site.ts", setSiteVersion],
  ];
  for (const [rel, set] of pins) {
    const path = join(skillDir, rel);
    if (!existsSync(path)) fail(`starter/skill has no ${rel}`);
    set(path, version);
  }
  if (!existsSync(join(skillDir, ".gitignore"))) {
    writeFileSync(join(skillDir, ".gitignore"), "bin/\n");
    files.push(".gitignore");
  }
  return files;
}
