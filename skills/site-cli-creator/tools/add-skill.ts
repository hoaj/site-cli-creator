#!/usr/bin/env bun
// bun tools/add-skill.ts --dir <plugin> --skill <name> (--origin <url> [--site <url>] --auth login|none | --from <plugin>/skills/<skill>) --daily-check on|off
// Scaffolds skills/<skill>/ from starter/skill (SPEC §2 add-skill).
// STARTER_DIR overrides the Starter code location (tests only).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseFlags, requireKebab } from "./lib/args";
import { addSkillToManifests, readJson, writeJson } from "./lib/manifests";
import { carrySkill, readMovedSkill } from "./lib/move-skill";
import { fail, runTool } from "./lib/output";
import { generatorVersion, starterDir, toolCommand } from "./lib/paths";
import { generatedPath, pluginTokens, readGenerated, readManifest, recordedLayout, SEMVER, withPluginLock } from "./lib/plugin-files";
import { copySkillStarter, sessionEnv, unwiredSessions, wireSessions } from "./lib/render";
import { parseHttpUrl, parseOrigin, repoFromManifest, requireDir } from "./lib/scaffold";
import { assertNoTokens, type Auth, type Tokens } from "./lib/template";
import { compareVersions } from "./lib/upgrade";

const USAGE = "bun tools/add-skill.ts --dir <plugin> --skill <name> (--origin <url> [--site <url>] --auth login|none | --from <plugin>/skills/<skill>) --daily-check on|off";

await runTool(async () => {
  const { values } = parseFlags(
    process.argv.slice(2),
    {
      dir: { type: "string", required: true, help: "the plugin's root folder" },
      skill: { type: "string", required: true, help: "CLI skill name, kebab-case" },
      origin: { type: "string", help: "scheme + host the frontend calls, no path (https://www.example.com); required unless --from" },
      site: { type: "string", help: "the site the user knows, which the skill's SKILL.md names and site.ts's `site` records, when --origin is a service on another host (default: --origin)" },
      auth: { type: "string", help: "login (the Tasks need the user signed in) or none; required unless --from" },
      "daily-check": {
        type: "string",
        required: true,
        help: "on or off: whether the plugin repo's daily drift check runs this skill's read-only check (site.ts dailyCheck); ask the maintainer",
      },
      from: {
        type: "string",
        help: "a CLI skill built in another plugin, <plugin>/skills/<skill>, to move here: origin and auth come from its site.ts, the site from its site.ts `site`, else its SKILL.md (leave out --origin, --site and --auth); --skill must be its name",
      },
    },
    USAGE,
  );
  const skill = requireKebab("skill", values.skill);
  const dailyCheck = values["daily-check"];
  if (dailyCheck !== "on" && dailyCheck !== "off") fail(`--daily-check must be on or off, got "${dailyCheck}"`);
  const pluginDir = requireDir(resolve(values.dir), "plugin dir");
  if (values.from !== undefined) {
    if (values.origin !== undefined || values.site !== undefined || values.auth !== undefined) {
      fail("--from reads origin and auth from the moved skill's site.ts, the site from its site.ts `site`, else its SKILL.md: leave out --origin, --site and --auth");
    }
  } else {
    for (const name of ["origin", "auth"] as const) if (!values[name]?.trim()) fail(`missing --${name}\nusage: ${USAGE}`);
    if (values.auth !== "login" && values.auth !== "none") fail(`--auth must be login or none, got "${values.auth}"`);
  }

  const manifest = readManifest(pluginDir);
  const { plugin, version } = manifest;
  if (skill === `${plugin}-feedback`) fail(`"${skill}" is the plugin's Feedback skill`);
  if (skill === `${plugin}-deploy`) fail(`"${skill}" is the plugin's Deploy skill`);
  const repo = repoFromManifest(manifest.repository);
  const generated = readGenerated(pluginDir);
  const { layout, PREFIX, PLUGIN_DIR } = recordedLayout(generated);

  const moved = values.from !== undefined ? readMovedSkill(resolve(values.from), pluginDir, skill) : undefined;
  const origin = moved?.origin ?? parseOrigin(values.origin as string);
  const auth = moved?.auth ?? (values.auth as Auth);
  const site = moved?.site ?? (values.site !== undefined ? parseHttpUrl(values.site, "site").origin : origin);
  const skillDir = join(pluginDir, "skills", skill);
  const skillStarter = requireDir(join(starterDir(), "skill"), "starter/skill");

  const tokens: Tokens = {
    ...pluginTokens({ ...manifest, repo, maintainer: generated?.maintainer }),
    SKILL: skill,
    // The Starter version this skill is copied from, as its generated.json record says (SPEC §5).
    GENERATOR_VERSION: generatorVersion(),
    ORIGIN: origin,
    SITE: site,
    AUTH: auth,
    PREFIX,
    PLUGIN_DIR,
  };
  const warnings: string[] = [];
  // Locked before the first write, so a run that times out leaves nothing behind.
  const { files, manifests, wired } = withPluginLock(pluginDir, () => {
    if (existsSync(skillDir)) fail(`${skillDir} already exists`);
    const files = copySkillStarter(skillStarter, skillDir, tokens, layout, version);
    if (moved) warnings.push(...carrySkill(moved, skillDir, { plugin, repo, version, generatedWith: generatorVersion() }));
    // The maintainer's answer to the daily drift check question (SPEC §10): the Starter's line says true.
    const sitePath = join(skillDir, "cli", "src", "site.ts");
    const siteSource = readFileSync(sitePath, "utf8");
    const dailyCheckLine = /^(\s*dailyCheck: )(?:true|false),$/m;
    if (!dailyCheckLine.test(siteSource)) fail("starter/skill's site.ts has no `dailyCheck: true,` line");
    writeFileSync(sitePath, siteSource.replace(dailyCheckLine, `$1${dailyCheck === "on"},`));
    assertNoTokens(skillDir);
    const g = generated?.generatedWith;
    const v = generatorVersion();
    if (g !== undefined && SEMVER.test(g)) {
      if (compareVersions(g, v) < 0) {
        warnings.push(`the plugin is at ${g} (generated.json's generatedWith), this generator at ${v}: the new skill gets the ${v} Starter code and the plugin's other parts keep ${g}. To keep them in step, run upgrade first, in its own PR (reference/upgrade.md)`);
      } else if (compareVersions(g, v) > 0) {
        warnings.push(`the plugin is at ${g} (generated.json's generatedWith), newer than this generator (${v}): the new skill got the older ${v} Starter code. Update the generator first (/plugin marketplace update hoaj), then remove skills/${skill} and run add-skill again`);
      }
    }
    const manifests = addSkillToManifests(pluginDir, skill);
    // The Starter version this skill was copied from: upgrade merges from it (SPEC §5).
    if (generated?.generatedWith !== undefined) {
      const genPath = generatedPath(pluginDir);
      const current = readJson<Record<string, unknown>>(genPath);
      const skills = current.skills && typeof current.skills === "object" ? (current.skills as Record<string, unknown>) : {};
      writeJson(genPath, { ...current, skills: { ...skills, [skill]: generatorVersion() } });
    }
    const wired = auth !== "login" || layout !== "standalone" || wireSessions(pluginDir, sessionEnv(plugin, skill));
    return { files, manifests, wired };
  });

  if (!wired) warnings.push(unwiredSessions(sessionEnv(plugin, skill)));

  return {
    skillDir,
    plugin,
    skill,
    origin,
    site,
    auth,
    dailyCheck: dailyCheck === "on",
    version,
    files: files.sort(),
    manifests,
    ...(warnings.length ? { warnings } : {}),
    ...(moved ? { from: moved.dir } : {}),
    next: moved ? `${toolCommand("regen")} --skill-dir ${skillDir}` : `${toolCommand("capture")} --skill-dir ${skillDir} --task <slug> --url <start>`,
  };
});
