#!/usr/bin/env bun
// bun tools/upgrade.ts --dir <plugin> [--starters <folder>]
// Brings a plugin's Starter code to this generator's (SPEC §5 upgrade): renders every past Starter version
// from the one each part was copied from (the plugin's own files: generated.json's generatedWith; each CLI
// skill: its version in generated.json's `skills`, else generatedWith, with every older version a base too) and this
// generator's, merges each Starter file three ways from the past version closest to it, leaves the site's own code
// alone, and records the new generatedWith.
// Past Starter code comes from the generator's version tags on GitHub, or from --starters.
// STARTER_DIR overrides the target (tests only).

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseFlags } from "./lib/args";
import { MANIFESTS, readJson, writeJson } from "./lib/manifests";
import { fail, progress, runTool } from "./lib/output";
import { GENERATOR_ROOT, generatorVersion, starterDir } from "./lib/paths";
import { generatedPath } from "./lib/plugin-files";
import { repoFromManifest, requireDir } from "./lib/scaffold";
import { compareVersions, isSiteCode, localStarters, mergeStarter, pickBase, readPlugin, renderStarter, skillOf, wireLoginSessions, type PluginState, type Render, type StarterSource } from "./lib/upgrade";

/** How many past versions are downloaded at once. */
const DOWNLOADS = 5;

const USAGE = "bun tools/upgrade.ts --dir <plugin> [--starters <folder>]";
const OFFLINE = "or pass --starters <folder> holding a <X.Y.Z>/ copy of each version's skills/site-cli-creator/starter/";

/** The generator's own GitHub repo, where its version tags are. */
function generatorRepo(): string {
  return repoFromManifest(readJson(join(GENERATOR_ROOT, MANIFESTS.claude)).repository);
}

function run(args: string[], cwd?: string): { ok: boolean; out: string; err: string } {
  const proc = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe" });
  return { ok: proc.success, out: proc.stdout.toString(), err: proc.stderr.toString().trim() };
}

/** The generator's version tags vX.Y.Z on GitHub; each version's Starter code is downloaded once, when first asked for. */
function githubStarters(repo: string, scratch: string): StarterSource {
  progress(`listing the version tags of ${repo}`);
  const ls = run(["git", "ls-remote", "--tags", "--refs", `https://github.com/${repo}.git`]);
  if (!ls.ok) fail(`could not list the tags of ${repo} (${ls.err || "git ls-remote failed"}), ${OFFLINE}`);
  const versions = ls.out
    .split("\n")
    .map((l) => /\trefs\/tags\/v(\d+\.\d+\.\d+)$/.exec(l)?.[1])
    .filter((v): v is string => !!v)
    .sort(compareVersions);
  const got = new Map<string, string>();
  return {
    versions,
    async get(version) {
      const known = got.get(version);
      if (known) return known;
      const url = `https://codeload.github.com/${repo}/tar.gz/refs/tags/v${version}`;
      progress(`downloading the Starter code of v${version}`);
      const res = await fetch(url);
      if (!res.ok) fail(`downloading ${url} answered ${res.status}, ${OFFLINE}`);
      const archive = join(scratch, `v${version}.tar.gz`);
      writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
      const src = join(scratch, "src", version);
      mkdirSync(src, { recursive: true });
      const tar = run(["tar", "-xzf", archive, "-C", src]);
      if (!tar.ok) fail(`unpacking v${version} failed: ${tar.err}`);
      const [top] = readdirSync(src);
      if (!top) fail(`the v${version} archive is empty`);
      const starter = requireDir(join(src, top, "skills", "site-cli-creator", "starter"), `starter/ in v${version}`);
      got.set(version, starter);
      return starter;
    },
  };
}

type Floor = { version: string; approximate: boolean };

/**
 * The version each CLI skill's Starter code was copied from (its floor), and the oldest version that can be a base of
 * its files (`since`): the floor, except for a skill with no record.
 */
function skillFloors(state: PluginState, past: string[], pluginBase: Floor, to: string) {
  const out: Record<string, { version: string; from: "generated.json" | "generatedWith" | "oldest"; approximate?: true }> = {};
  const since: Record<string, string> = {};
  for (const skill of state.skills) {
    const want = state.skillVersions[skill.name];
    if (want) {
      const b: Floor | null = compareVersions(want, to) >= 0 ? { version: to, approximate: false } : pickBase(past, want);
      if (!b) fail(`no Starter code at or below ${want} (skills/${skill.name} in generated.json), ${OFFLINE}`);
      out[skill.name] = { version: b.version, from: "generated.json", ...(b.approximate ? { approximate: true as const } : {}) };
      since[skill.name] = b.version;
      continue;
    }
    // No record: added at generatedWith (add-skill before this generator recorded only another version), or by a
    // generator before 0.23.0, which kept none, maybe after upgrade moved generatedWith past it. So every past version
    // is a base, the closest one per file. In a plugin at this version every skill has a record (add-skill and
    // upgrade write one): a skill without one is from before 0.23.0, and its floor is the oldest version.
    if (!past[0]) fail(`no past Starter code for skills/${skill.name}, which generated.json holds no record of, ${OFFLINE}`);
    out[skill.name] = compareVersions(pluginBase.version, to) < 0 ? { version: pluginBase.version, from: "generatedWith", ...(pluginBase.approximate ? { approximate: true as const } : {}) } : { version: past[0], from: "oldest" };
    since[skill.name] = past[0];
  }
  return { bases: out, since };
}

await runTool(async () => {
  const { values } = parseFlags(
    process.argv.slice(2),
    {
      dir: { type: "string", required: true, help: "the plugin's root folder (plugins/<plugin> in a shared repo)" },
      starters: {
        type: "string",
        help: "a folder with a <X.Y.Z>/ copy of each past version's starter/, instead of downloading them from the generator's tags (offline, tests)",
      },
    },
    USAGE,
  );
  const dir = requireDir(resolve(values.dir), "plugin dir");
  const state = readPlugin(dir);
  const from = state.generatedWith;
  const to = generatorVersion();
  // Only the records of CLI skills the plugin still has count; a skill with no record may be older than generatedWith.
  const recorded = state.skills.map((sk) => state.skillVersions[sk.name]).filter((v): v is string => !!v);
  if (compareVersions(from, to) === 0 && recorded.length === state.skills.length && recorded.every((v) => v === to)) return { dir, from, to, upToDate: true };
  for (const v of [from, ...recorded]) {
    if (compareVersions(v, to) > 0) fail(`the plugin has Starter code from generator ${v}, newer than this one (${to}): update site-cli-creator first (/plugin marketplace update hoaj)`);
  }
  const status = run(["git", "status", "--porcelain"], state.root);
  if (!status.ok) fail(`${state.root} is not a git checkout (${status.err}): upgrade writes into a branch you review as a PR`);
  if (status.out.trim()) fail(`${state.root} has uncommitted changes: commit or stash them first, so the upgrade is the branch's only change`);

  const repo = generatorRepo();
  const scratch = mkdtempSync(join(tmpdir(), "site-cli-upgrade-"));
  try {
    const source = values.starters ? localStarters(requireDir(resolve(values.starters), "--starters")) : githubStarters(repo, scratch);
    const past = source.versions.filter((v) => compareVersions(v, to) < 0);

    // The version each part was copied from: its floor. Only Starter code from there up can be a file's base.
    // A plugin already at this version keeps its own files; only a skill a record holds back is merged.
    const pluginBase = compareVersions(from, to) === 0 ? { version: to, approximate: false } : pickBase(past, from);
    if (!pluginBase) fail(`no Starter code at or below ${from} (the plugin's generatedWith) in ${values.starters ?? `${repo}'s tags`}, ${OFFLINE}`);
    const { bases: skillBases, since } = skillFloors(state, past, pluginBase, to);
    const oldest = [pluginBase.version, ...Object.values(skillBases).map((b) => b.version)].sort(compareVersions)[0]!;
    const first = [oldest, ...Object.values(since)].sort(compareVersions)[0]!;

    const wanted = past.filter((v) => compareVersions(v, first) >= 0);
    const renders: Render[] = [];
    // Downloaded a few at a time, oldest first; of the failures in a batch the oldest version's is the one reported.
    for (let i = 0; i < wanted.length; i += DOWNLOADS) {
      const batch = wanted.slice(i, i + DOWNLOADS);
      const starters = await Promise.allSettled(batch.map((v) => source.get(v)));
      batch.forEach((version, n) => {
        const starter = starters[n]!;
        if (starter.status === "rejected") throw starter.reason;
        const dir = join(scratch, "renders", version);
        renderStarter(starter.value, dir, state, from);
        renders.push({ version, dir });
      });
    }
    progress(`merging the Starter code of v${oldest}…v${to} into ${state.plugin}`);
    const target = starterDir();
    const targetRender: Render = { version: to, dir: join(scratch, "target") };
    renderStarter(target, targetRender.dir, state, to);
    // In a plugin already at this version, a skill with no record may have taken it by hand: its copy is a base as well.
    if (compareVersions(from, to) === 0) renders.push(targetRender);
    const report = mergeStarter(
      state.root,
      renders,
      targetRender,
      (rel) => {
        const skill = skillOf(rel, state);
        return skill ? { floor: skillBases[skill]!.version, since: since[skill]! } : { floor: pluginBase.version, since: pluginBase.version };
      },
      scratch,
      (v) => [state.plugin, `starter v${v}`, `starter v${to}`],
      (rel) => isSiteCode(rel, state),
    );
    // A login skill whose session the workflow does not pass (add-skill could not write its lines, or they went).
    const unwired = wireLoginSessions(state, report);
    // site.ts is the site's code, but its generatedWith line is the generator's (add-skill fills it; doctor falls back to it).
    for (const skill of state.skills) {
      const site = join(dir, "skills", skill.name, "cli", "src", "site.ts");
      const text = readFileSync(site, "utf8");
      const next = text.replace(/^(\s*generatedWith:\s*)(["'])[^"']*\2/m, `$1"${to}"`);
      if (next !== text) writeFileSync(site, next);
    }
    // Every part is at this version now. Each CLI skill's record says so: a skill with no record may be older.
    const genPath = generatedPath(dir);
    writeJson(genPath, { ...readJson<Record<string, unknown>>(genPath), generatedWith: to, skills: Object.fromEntries(state.skills.map((sk) => [sk.name, to])) });

    // The site's own site.ts is never merged, but the runtime may read fields the new Starter site.ts added.
    const siteDiff = run(["git", "diff", "--no-index", "--no-color", join(await source.get(oldest), "skill/cli/src/site.ts"), join(target, "skill/cli/src/site.ts")]);
    const touched = [...report.added, ...report.updated, ...report.merged, ...report.conflicts, ...report.binaryConflicts];
    // The generator's commits between the versions; this version may not be tagged yet (the merge procedure tags it right after the merge).
    const head = source.versions.includes(to) ? `v${to}` : "main";
    return {
      dir,
      from,
      to,
      bases: { plugin: { version: pluginBase.version, ...(pluginBase.approximate ? { approximate: true } : {}) }, skills: skillBases },
      compare: `https://github.com/${repo}/compare/v${oldest}...${head}`,
      ...report,
      siteTemplateDiff: siteDiff.out.trim() || null,
      ...(unwired ? { warnings: [unwired] } : {}),
      workflowsChanged: touched.some((f) => f.startsWith(".github/workflows/")),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
