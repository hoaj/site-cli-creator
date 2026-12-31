// add-skill --from (SPEC §2 add-skill): a CLI skill built in another plugin, moved into this one on this generator's Starter code.
import { cpSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { MANIFESTS, readJson } from "./manifests";
import { fail } from "./output";
import { generatorVersion } from "./paths";
import { readGenerated, readManifest, SEMVER } from "./plugin-files";
import { DRIFT_CHECK_FILE, sessionEnv } from "./render";
import { repoFromManifest, requireDir } from "./scaffold";
import { isBinary } from "./template";
import { compareVersions, readSkill, siteLine } from "./upgrade";

export type MovedSkill = {
  dir: string;
  pluginDir: string;
  plugin: string;
  repo: string;
  skill: string;
  origin: string;
  auth: "login" | "none";
  site: string;
  starterVersion?: string;
  siteSource: string;
};

/** The folders of a CLI skill that hold the site's own code and Captures. */
const SITE_DIRS = ["captures", "cli/src/operations", "cli/src/commands", "cli/src/lib"];
/** The site.ts lines that name the plugin, set for the one the skill moves to. */
const PLUGIN_FIELDS = ["plugin", "skill", "repo", "version", "generatedWith"] as const;
const fieldLine = (field: string) => new RegExp(`^(\\s*${field}:\\s*)(["'])[^"']*\\2`, "m");

/** A text file with LF line endings: a Windows checkout has CRLF. */
const readText = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");

/** The files under `dir`, as paths relative to it with "/"; none when it is missing. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((rel) => !rel.split(sep).includes("node_modules") && statSync(join(dir, rel)).isFile())
    .map((rel) => rel.split(sep).join("/"))
    .sort();
}

/** What installing, building and running leave in a skill: not the old skill's to carry. */
const BUILD_OUTPUT = /^(bin|cli\/bin|cli\/dist)\/|(^|\/)(bun\.lock|\.DS_Store|[^/]*\.log)$/;

/** A file's content as far as a move compares it: without what add-skill itself sets for the plugin. */
function compared(path: string): string {
  if (basename(path) === "package.json") return JSON.stringify({ ...readJson<object>(path), name: undefined, version: undefined });
  const text = readText(path);
  // install.sh names the plugin's repo, owner and release tags.
  return basename(path) === "install.sh" ? text.replace(/^(#   4\. download |REPO=|TAG_PREFIX=|OWNER=).*$/gm, "") : text;
}

/** The old skill's files that the move replaced with this generator's Starter code, or dropped. */
function uncarried(moved: MovedSkill, skillDir: string): string[] {
  // The site's folders are copied whole, site.ts is carried over line by line, carrySkillMd warns of SKILL.md, and regen
  // writes registry.ts again from the carried Operations and commands.
  const carried = (rel: string) =>
    rel === "SKILL.md" || rel === "cli/src/site.ts" || rel === "cli/src/registry.ts" || SITE_DIRS.some((dir) => rel.startsWith(`${dir}/`));
  const missing: string[] = [];
  const differ: string[] = [];
  for (const rel of filesUnder(moved.dir).filter((f) => !BUILD_OUTPUT.test(f) && !carried(f))) {
    if (!existsSync(join(skillDir, rel))) missing.push(`not carried: ${rel}: copy it by hand if the skill needs it`);
    else if (compared(join(moved.dir, rel)) !== compared(join(skillDir, rel))) differ.push(rel);
  }
  if (!differ.length) return missing;
  return [
    ...missing,
    `these files of the moved skill differ from this generator's Starter code, which may be only the Starter version or may be a local fix: compare them with git diff --no-index ${moved.dir}/<file> ${skillDir}/<file>: ${differ.join(", ")}`,
  ];
}

/** What add-skill needs of the CLI skill at `from`, refusing everything it cannot move before anything is written. */
export function readMovedSkill(from: string, targetPluginDir: string, skill: string): MovedSkill {
  requireDir(from, "--from");
  const sitePath = join(from, "cli/src/site.ts");
  if (basename(dirname(from)) !== "skills" || !existsSync(sitePath)) fail(`--from must be a CLI skill's folder, <plugin>/skills/<skill>, with cli/src/site.ts: none at ${from}`);
  const pluginDir = resolve(from, "..", "..");
  if (pluginDir === resolve(targetPluginDir)) fail(`--from ${from} is a skill of this plugin`);
  const oldSkill = basename(from);
  if (skill !== oldSkill) fail(`--skill must be the moved skill's name, "${oldSkill}", with --from: rename it by hand afterwards if needed`);
  const manifest = readManifest(pluginDir);
  const repo = repoFromManifest(manifest.repository);
  const { origin, auth, site: named } = readSkill(pluginDir, oldSkill);
  const siteSource = readText(sitePath);
  for (const field of PLUGIN_FIELDS) if (!fieldLine(field).test(siteSource)) fail(`${sitePath} has no ${field} line`);
  if (!/^\s*dailyCheck: (?:true|false),$/m.test(siteSource)) {
    fail(`${sitePath} has no dailyCheck line (a generator before 0.18.0): add \`dailyCheck: true,\` below its auth line and run again`);
  }
  const site = named ?? origin;
  const generated = readGenerated(pluginDir);
  const starterVersion = generated?.skills[oldSkill] ?? generated?.generatedWith;
  return { dir: from, pluginDir, plugin: manifest.plugin, repo, skill: oldSkill, origin, auth, site, starterVersion, siteSource };
}

/** What still lists the moved skill in the old plugin, for that plugin's own PR (reference/add-skill.md); read only. */
function oldPluginLeftovers(moved: MovedSkill, targetRepo: string): string {
  const entry = `./skills/${moved.skill}`;
  const manifests = Object.values(MANIFESTS).filter((rel) => {
    const path = join(moved.pluginDir, rel);
    const skills = existsSync(path) ? readJson<{ skills?: unknown }>(path).skills : undefined;
    return Array.isArray(skills) && skills.includes(entry);
  });
  // git rm keeps the gitignored cli/node_modules, and the old plugin's bump then fails on the folder left.
  const parts = [`delete skills/${moved.skill}/ from disk too (rm -rf skills/${moved.skill}: git rm leaves its gitignored cli/node_modules, and bun run bump then fails)`];
  if (manifests.length) parts.push(`remove "${entry}" from ${manifests.join(", ")}`);
  if (readGenerated(moved.pluginDir)?.skills[moved.skill] !== undefined) parts.push(`remove skills.${moved.skill} from generated.json`);
  const workflow = join(moved.pluginDir, DRIFT_CHECK_FILE);
  const text = existsSync(workflow) ? readFileSync(workflow, "utf8") : "";
  const wired = sessionEnv(moved.plugin, moved.skill).map((l) => l.split(":")[0] as string).filter((n) => new RegExp(`^ *${n}:`, "m").test(text));
  if (wired.length) parts.push(`remove the ${wired.join(" and ")} lines from ${DRIFT_CHECK_FILE} and delete those secrets (gh secret delete <name> --repo ${moved.repo})`);
  parts.push(`add a README line that points to ${targetRepo}`);
  return `the skill is still in the old plugin, ${moved.pluginDir} (${moved.repo}): in that plugin's own PR, ${parts.join("; ")}; then bun run bump major there, which the maintainer must agree to, since its users lose the skill's commands (reference/add-skill.md)`;
}

/** Carries the moved skill's own parts over the Starter code in `skillDir`. Returns what is left to the maintainer. */
export function carrySkill(moved: MovedSkill, skillDir: string, target: { plugin: string; repo: string; version: string; generatedWith: string }): string[] {
  const copied: string[] = [];
  for (const rel of SITE_DIRS) {
    const from = join(moved.dir, rel);
    if (!existsSync(from)) continue;
    cpSync(from, join(skillDir, rel), { recursive: true, force: true, filter: (p) => !p.split(sep).includes("node_modules") });
    copied.push(...filesUnder(from).map((f) => `${rel}/${f}`));
  }

  const values = { ...target, skill: moved.skill };
  let siteSource = moved.siteSource;
  for (const field of PLUGIN_FIELDS) siteSource = siteSource.replace(fieldLine(field), (_line, before: string) => `${before}"${values[field]}"`);
  // A skill made before 0.45.0 has no site line.
  if (siteLine(siteSource) === undefined && /^https?:\/\//.test(moved.site)) {
    siteSource = siteSource.replace(/^([ \t]*)origin:.*$/m, (line, indent: string) => `${line}\n${indent}site: "${moved.site}",`);
  }
  writeFileSync(join(skillDir, "cli/src/site.ts"), siteSource);
  const warnings = carrySkillMd(join(moved.dir, "SKILL.md"), join(skillDir, "SKILL.md"));

  const literals = moved.repo !== target.repo ? [moved.repo] : [];
  if (moved.plugin !== target.plugin) literals.push(`${moved.plugin}-feedback`, `${moved.plugin}-deploy`);
  for (const rel of [...copied, "cli/src/site.ts", "SKILL.md"]) {
    const raw = readFileSync(join(skillDir, rel));
    if (isBinary(raw)) continue;
    // As a whole name: acme/shop is not named by acme/shop-2, nor shop-feedback by myshop-feedback.
    const found = literals.filter((l) => new RegExp(`(?<![\\w-])${RegExp.escape(l)}(?![\\w-])`).test(raw.toString("utf8")));
    if (found.length) warnings.push(`skills/${moved.skill}/${rel} still names the old plugin (${found.join(", ")}): change it to this plugin's (${target.repo}, ${target.plugin}-feedback) or remove it`);
  }

  warnings.push(...uncarried(moved, skillDir));

  const dependencies = (dir: string): string[] => {
    const path = join(dir, "cli/package.json");
    if (!existsSync(path)) return [];
    const pkg = readJson<{ dependencies?: object; devDependencies?: object }>(path);
    return Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
  };
  const listed = new Set(dependencies(skillDir));
  const extra = dependencies(moved.dir).filter((d) => !listed.has(d));
  if (extra.length) warnings.push(`the moved skill's cli/package.json also lists ${extra.join(", ")}: add those the moved code imports to skills/${moved.skill}/cli/package.json`);

  const sv = moved.starterVersion;
  const v = generatorVersion();
  if (sv !== undefined && SEMVER.test(sv) && compareVersions(sv, v) > 0) {
    warnings.push(`the moved skill's Starter code is at ${sv}, newer than this generator (${v}): it now runs ${v}'s, and its site code may need what ${v} lacks. Update the generator first, remove skills/${moved.skill} and run add-skill again`);
  }
  warnings.push(oldPluginLeftovers(moved, target.repo));
  return warnings;
}

/** The `## ` headings of a Markdown text, outside its code blocks. */
const headings = (text: string) => text.replace(/^```[\s\S]*?^```/gm, "").match(/^## .+$/gm) ?? [];

/**
 * Carries the moved SKILL.md's description line and the `## When NOT to use` lines above its never list: its other
 * hand-written parts are left to the maintainer. Returns what to tell them.
 */
function carrySkillMd(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  const old = readText(from);
  let text = readFileSync(to, "utf8");
  const description = /^description: .*$/m.exec(/^---\n([\s\S]*?)\n---\n/.exec(old)?.[1] ?? "")?.[0];
  if (description !== undefined) text = text.replace(/^description: .*$/m, () => description);
  const section = /(## When NOT to use\n)([\s\S]*?)(<!-- never:start -->)/;
  const lines = section.exec(old)?.[2];
  if (lines !== undefined) text = text.replace(section, (_m, heading: string, _lines: string, never: string) => heading + lines + never);
  writeFileSync(to, text);

  const warnings: string[] = [];
  if (!old.includes("<!-- never:start -->")) {
    warnings.push(`the moved skill's SKILL.md has no <!-- never:start --> marker, so its hand-written \`## When NOT to use\` lines were not carried: copy them from ${from} into ${to}`);
  }
  const kept = new Set(headings(text));
  const lost = headings(old).filter((h) => !kept.has(h));
  if (lost.length) warnings.push(`the new SKILL.md lacks these sections of the moved skill's (${from}), not carried: ${lost.join(", ")}. Copy those the skill needs into ${to}`);
  return warnings;
}
