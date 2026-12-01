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

/** The line in drift-check.yml below which each login skill's secrets are passed, one line each. */
const CI_SESSIONS = /^( *)# CI sessions:.*\n((?: *(?:SESSION|ACCOUNT)_\w+: .*\n)*)/m;

/** The lines that pass a login skill's CI session, and its account, to the daily drift check. */
export const sessionEnv = (plugin: string, skill: string): string[] => [accountName, secretName].map((name) => secretLine(name({ plugin, skill })));

/**
 * Passes the login skills' secrets to the daily drift check, keeping the lines that are there. False when the
 * workflow has no CI_SESSIONS line to put them under; a repo without the workflow has nothing to pass them to.
 */
export function wireSessions(root: string, plugin: string, skills: string[]): boolean {
  const path = join(root, WORKFLOWS, DRIFT_CHECK.workflow.replace("__PREFIX__", ""));
  if (skills.length === 0 || !existsSync(path)) return true;
  const text = readFileSync(path, "utf8");
  const found = CI_SESSIONS.exec(text);
  if (!found) return false;
  const [block, indent, lines] = found as unknown as [string, string, string];
  const all = new Set([...lines.split("\n").map((l) => l.trim()).filter(Boolean), ...skills.flatMap((s) => sessionEnv(plugin, s))]);
  const marker = block.slice(0, block.length - lines.length);
  writeFileSync(path, text.replace(block, () => marker + [...all].sort().map((l) => `${indent}${l}\n`).join("")));
  return true;
}

/**
 * Copies starter/skill into `skillDir` and sets the plugin `version` in its three pins (SKILL.md,
 * cli/package.json, site.ts), plus a `.gitignore` holding `bin/` when the Starter has none. Returns the
 * written paths relative to `skillDir`.
 */
export function copySkillStarter(skillStarter: string, skillDir: string, tokens: Tokens, layout: Layout, version: string): string[] {
  const files = copyTemplate(skillStarter, skillDir, tokens, { layout });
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
