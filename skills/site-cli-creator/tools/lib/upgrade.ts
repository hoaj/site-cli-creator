// upgrade (SPEC §5): bring a plugin's Starter code from the generator versions it was copied from to this one.
// The plugin's own files came from the Starter code of generated.json's generatedWith (new); each CLI skill's
// from the generator that ran add-skill, which may be newer (generated.json's `skills`, else inferred).
// Both the base and the target Starter code are rendered with the plugin's own values, as new and
// add-skill would have written them, and each Starter file is merged three ways: the plugin's file, the
// base render and the target render. The site's own code is never touched.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { MARKETPLACES, readJson } from "./manifests";
import { fail } from "./output";
import { generatedPath, pluginTokens, readGenerated, readManifest, recordedLayout, SEMVER } from "./plugin-files";
import { copyPluginStarter, copySkillStarter, DRIFT_CHECK_FILE, sessionEnv, unwiredSessions, wiredSessions, wireSessions } from "./render";
import { repoFromManifest } from "./scaffold";
import { isBinary, type Layout, type Tokens } from "./template";

export type PluginSkill = { name: string; origin: string; auth: "login" | "none"; site?: string };

export type PluginState = {
  /** The repo root: the plugin's root, or the shared repo's root for plugins/<plugin>. */
  root: string;
  /** The plugin's folder relative to root: "." or plugins/<plugin>. */
  pluginDir: string;
  layout: Layout;
  plugin: string;
  version: string;
  generatedWith: string;
  /** generated.json's `skills`: the generator version a CLI skill's Starter code was copied from (add-skill and upgrade write it). */
  skillVersions: Record<string, string>;
  tokens: Tokens;
  skills: PluginSkill[];
  /** The lines of the plugin's drift-check workflow that pass its login skills' sessions. */
  sessionLines: string[];
};

export function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => {
    const m = SEMVER.exec(v);
    if (!m) fail(`not a X.Y.Z version: ${JSON.stringify(v)}`);
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  }) as [number[], number[]];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

/**
 * The Starter version to merge from for a part copied from `want`: `want` itself when the source has it,
 * or, when that version was never tagged (it never reached the generator's main), the highest one below
 * it, marked approximate.
 */
export function pickBase(versions: string[], want: string): { version: string; approximate: boolean } | null {
  if (versions.includes(want)) return { version: want, approximate: false };
  const best = versions.filter((v) => compareVersions(v, want) < 0).sort(compareVersions).at(-1);
  return best ? { version: best, approximate: true } : null;
}

/** Where the Starter code of past generator versions comes from: the generator's tags, or a local folder. */
export type StarterSource = {
  /** Every version it holds, as X.Y.Z. */
  versions: string[];
  /** The starter/ folder of one of those versions. */
  get(version: string): Promise<string>;
};

/** A folder holding one `<X.Y.Z>/` subfolder per version, each a copy of that version's starter/ (--starters). */
export function localStarters(dir: string): StarterSource {
  const versions = readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && SEMVER.test(d.name))
    .map((d) => d.name)
    .sort(compareVersions);
  return { versions, get: async (v) => join(dir, v) };
}

/** A site.ts's own `site` line, after the key: at the origin line's indentation, so a `site` key nested in the site's code is not it. */
export function siteLine(source: string): string | undefined {
  const indent = /^([ \t]*)origin:/m.exec(source)?.[1];
  return indent === undefined ? undefined : new RegExp(`^${indent}site:(.*)$`, "m").exec(source)?.[1];
}

const isHttpUrl = (value: string | undefined): value is string => value !== undefined && /^https?:\/\/\S+$/.test(value);

/**
 * A CLI skill's origin, auth and site, read back from its site.ts (add-skill wrote them from --origin, --auth and
 * --site). A skill made before site.ts had a `site` line: the http(s) URL its SKILL.md's "is a CLI for …;" names.
 */
export function readSkill(pluginDir: string, name: string): PluginSkill {
  const path = join(pluginDir, "skills", name, "cli", "src", "site.ts");
  const text = readFileSync(path, "utf8");
  const origin = /^\s*origin:\s*["']([^"']+)["']/m.exec(text)?.[1];
  const auth = /^\s*auth:\s*["'](login|none)["']/m.exec(text)?.[1] as "login" | "none" | undefined;
  if (!origin || !auth) fail(`${path} has no origin or auth line to read the skill's Starter tokens from`);
  const skillMd = join(pluginDir, "skills", name, "SKILL.md");
  const named = existsSync(skillMd) ? /is a CLI for (.+?); below,/.exec(readFileSync(skillMd, "utf8"))?.[1] : undefined;
  const recorded = /^\s*["']([^"']+)["']/.exec(siteLine(text) ?? "")?.[1];
  const site = [recorded, named].find(isHttpUrl);
  return { name, origin, auth, ...(site !== undefined ? { site } : {}) };
}

/** Reads what the Starter code was filled with in this plugin: its manifest, generated.json and each CLI skill's site.ts. */
export function readPlugin(dir: string): PluginState {
  const manifest = readManifest(dir);
  const { plugin, version } = manifest;
  const generated = readGenerated(dir);
  if (!generated) fail(`${generatedPath(dir)} not found: upgrade works on a plugin made by site-cli-creator's new`);
  const { generatedWith, pluginDir, skills: skillVersions } = generated;
  if (generatedWith === undefined) fail(`${generatedPath(dir)} has no generatedWith`);
  const repo = repoFromManifest(manifest.repository);
  // As add-skill filled them: a renamed plugin keeps its folder, tags and workflow names.
  const { layout, ...layoutTokens } = recordedLayout(generated);
  const root = pluginDir === "." ? dir : join(dir, ...pluginDir.split("/").map(() => ".."));
  let marketplace = plugin;
  if (layout === "shared") {
    // The README installs from the shared repo's marketplace (new --into read its name the same way).
    for (const rel of Object.values(MARKETPLACES)) {
      const path = join(root, rel);
      if (!existsSync(path)) continue;
      const name = readJson<{ name?: unknown }>(path).name;
      if (typeof name === "string") {
        marketplace = name;
        break;
      }
    }
  }
  const tokens: Tokens = {
    ...pluginTokens({ ...manifest, repo, maintainer: generated.maintainer }),
    ...layoutTokens,
    MARKETPLACE: marketplace,
  };
  const skillsDir = join(dir, "skills");
  const skills = existsSync(skillsDir)
    ? readdirSync(skillsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && existsSync(join(skillsDir, d.name, "cli", "src", "site.ts")))
        .map((d) => readSkill(dir, d.name))
        .sort((a, b) => a.name.localeCompare(b.name))
    : [];
  return { root, pluginDir, layout, plugin, version, generatedWith, skillVersions, tokens, skills, sessionLines: wiredSessions(root) };
}

/** Paths in a CLI skill that hold the site's own code or what regen writes: the merge never touches them. */
const SITE_CODE = [/^cli\/src\/site\.ts$/, /^cli\/src\/registry\.ts$/, /^cli\/src\/(operations|commands|lib)\//, /^captures\//];

/**
 * Renders one version's Starter code for this plugin into `out`, laid out like the plugin's repo root, with
 * the plugin's current version in every pin, so two renders differ only where the Starter code changed.
 * `generatorVersion` fills __GENERATOR_VERSION__, which add-skill fills with the version it copies (site.ts is the site's code: never merged).
 */
export function renderStarter(starter: string, out: string, state: PluginState, generatorVersion: string): void {
  const tokens: Tokens = { ...state.tokens, GENERATOR_VERSION: generatorVersion };
  const dir = join(out, state.pluginDir);
  copyPluginStarter(starter, out, dir, tokens, state.layout, state.version);
  wireSessions(out, state.sessionLines); // add-skill's lines are no edit of the file
  for (const skill of state.skills) {
    // SITE: site.ts's `site` (add-skill's --site), else the site SKILL.md names, else the origin.
    const skillTokens: Tokens = { ...tokens, SKILL: skill.name, ORIGIN: skill.origin, SITE: skill.site ?? skill.origin, AUTH: skill.auth };
    copySkillStarter(join(starter, "skill"), join(dir, "skills", skill.name), skillTokens, state.layout, state.version);
  }
}

/** A repo-relative path inside a CLI skill, as the skill and the path in it; null for the plugin's own files. */
function inSkill(rel: string, state: PluginState): { skill: string; path: string } | null {
  const prefix = `${state.pluginDir === "." ? "" : `${state.pluginDir}/`}skills/`;
  if (!rel.startsWith(prefix)) return null;
  const [skill, ...path] = rel.slice(prefix.length).split("/") as [string, ...string[]];
  return state.skills.some((s) => s.name === skill) ? { skill, path: path.join("/") } : null;
}

/** The CLI skill a repo-relative path belongs to, or null for the plugin's own files. */
export function skillOf(rel: string, state: PluginState): string | null {
  return inSkill(rel, state)?.skill ?? null;
}

export function isSiteCode(rel: string, state: PluginState): boolean {
  const at = inSkill(rel, state);
  return at !== null && SITE_CODE.some((re) => re.test(at.path));
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(relative(dir, p).split(sep).join("/"));
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.sort();
}

export type MergeReport = {
  /** New in the Starter code, now in the plugin. */
  added: string[];
  /**
   * Equal to a past Starter file (never edited in the plugin): replaced with the new Starter file. Also a file
   * whose only change was the new Starter file's executable bit.
   */
  updated: string[];
  /** Edited in the plugin and changed in the Starter code, on different lines: merged cleanly. */
  merged: string[];
  /** Edited in the plugin and changed in the Starter code on the same lines: conflict markers written. */
  conflicts: string[];
  /** A binary file edited in the plugin and changed in the Starter code: left as it was, no markers. */
  binaryConflicts: string[];
  /**
   * New in the Starter code since the file's part was copied (the floor's render lacks it), but the plugin already had a
   * file there equal to no past Starter version's (an edited hand copy of a later Starter file, or a file of its own):
   * never merged against a version it may not have started from, left as it was. A file equal to the new Starter file,
   * executable bit included, is in no list; one equal to a later past version's is `updated`.
   */
  addedInBoth: string[];
  /** In the old Starter code and not the new: reported, never deleted. */
  removedFromStarter: string[];
  /** Changed in the Starter code, but the plugin deleted its copy: left deleted. */
  deletedInPlugin: string[];
  /**
   * Edited files merged from a newer base than their part's (`bases`): the plugin's file is closest to that
   * version's, as when it took a later Starter fix by hand. Starter changes up to that version are taken as
   * already in the file.
   */
  newerBases: Record<string, string>;
};

/** One version's Starter code rendered for this plugin (renderStarter). */
export type Render = { version: string; dir: string };

/** A file's content for comparing and merging: text with LF line endings (a Windows checkout has CRLF), binary as is. */
function content(path: string): Buffer {
  const raw = readFileSync(path);
  return isBinary(raw) ? raw : Buffer.from(raw.toString("utf8").replace(/\r\n/g, "\n"));
}

const execBits = (path: string) => statSync(path).mode & 0o111;

/** How far apart two texts are: the lines one has that the other lacks, counted both ways (a line multiset). */
function linesApart(a: Buffer, b: Buffer): number {
  const counts = new Map<string, number>();
  for (const line of a.toString("utf8").split("\n")) counts.set(line, (counts.get(line) ?? 0) + 1);
  let n = 0;
  for (const line of b.toString("utf8").split("\n")) {
    const c = counts.get(line) ?? 0;
    if (c > 0) counts.set(line, c - 1);
    else n++;
  }
  for (const c of counts.values()) n += c;
  return n;
}

/** The past version whose `rel` has the fewest lines apart from `current`: the older on a tie. */
function closestBase(bases: Render[], rel: string, current: Buffer): (Render & { text: Buffer }) | null {
  let base: (Render & { text: Buffer }) | null = null;
  let best = Infinity;
  for (const r of bases) {
    const text = content(join(r.dir, rel));
    const n = isBinary(text) || isBinary(current) ? 0 : linesApart(text, current);
    if (n < best) {
      best = n;
      base = { ...r, text };
    }
  }
  return base;
}

/**
 * `git merge-file --diff3` of ours (the plugin's file) with base and theirs, all LF text; returns the merged
 * text and whether it holds conflicts. The labels name the sides in the conflict markers.
 */
function mergeFile(scratch: string, ours: Buffer, base: Buffer, theirs: Buffer, labels: [string, string, string]): { text: Buffer; conflict: boolean } {
  const [o, b, t] = ["ours", "base", "theirs"].map((n) => join(scratch, `merge-${n}`)) as [string, string, string];
  writeFileSync(o, ours);
  writeFileSync(b, base);
  writeFileSync(t, theirs);
  const proc = Bun.spawnSync(["git", "merge-file", "-p", "--diff3", "-L", labels[0], "-L", labels[1], "-L", labels[2], o, b, t], { stdout: "pipe", stderr: "pipe" });
  const code = proc.exitCode ?? 255;
  if (code < 0 || code > 127) fail(`git merge-file failed: ${proc.stderr.toString().trim() || `exit ${code}`}`);
  return { text: Buffer.from(proc.stdout), conflict: code > 0 };
}

/**
 * Merges every Starter file into the plugin at `root`, by the rules of SPEC §5. `renders` are the past
 * versions' renders (ascending) and `target` this generator's; `floorOf(rel)` is the version the file's part
 * was copied from (generatedWith, or a CLI skill's own), and only renders from it up are a file's bases: a
 * part already at the target's version is left as it is.
 * A file equal to one of them was never edited and takes the target; an edited one is merged three ways
 * from the closest of them (fewest lines apart, the older on a tie, so a doubt applies a change twice
 * rather than skipping it); a Starter file the floor's render lacks is added, or, when the plugin already has a
 * file there equal to none of them, left as it is and `addedInBoth`; a removed one or one the plugin deleted
 * (the floor's render has it) is only reported, and an edited one whose base is newer than the floor's is named
 * in `newerBases`. The target's executable bit is applied whenever the plugin kept its base's (one of the renders
 * equal to its file, else the closest), and a file whose only change is the bit is `updated`.
 * `skip` leaves out the site's code.
 */
export function mergeStarter(
  root: string,
  renders: Render[],
  target: Render,
  floorOf: (rel: string) => string,
  scratch: string,
  labels: (version: string) => [string, string, string],
  skip: (rel: string) => boolean,
): MergeReport {
  const report: MergeReport = { added: [], updated: [], merged: [], conflicts: [], binaryConflicts: [], addedInBoth: [], removedFromStarter: [], deletedInPlugin: [], newerBases: {} };
  const files = new Map(renders.map((r) => [r.version, new Set(listFiles(r.dir))]));
  const targetFiles = new Set(listFiles(target.dir));
  const all = new Set(targetFiles);
  for (const set of files.values()) for (const rel of set) all.add(rel);
  for (const rel of [...all].sort()) {
    if (skip(rel)) continue;
    const floor = floorOf(rel);
    if (compareVersions(floor, target.version) >= 0) continue;
    const bases = renders.filter((r) => compareVersions(r.version, floor) >= 0 && files.get(r.version)!.has(rel));
    const mine = join(root, rel);
    const inPlugin = existsSync(mine);
    if (!targetFiles.has(rel)) {
      if (inPlugin && bases.length) report.removedFromStarter.push(rel);
      continue;
    }
    const theirsPath = join(target.dir, rel);
    const theirs = content(theirsPath);
    // Whether the version the file's part was copied from had the file; else it is new in the Starter code since then.
    const atFloor = bases.find((r) => r.version === floor);
    if (!inPlugin) {
      // Deleted by the plugin only when the floor had the file.
      if (!atFloor) {
        mkdirSync(dirname(mine), { recursive: true });
        writeFileSync(mine, theirs);
        chmodSync(mine, statSync(theirsPath).mode & 0o777);
        report.added.push(rel);
      } else if (!content(join(atFloor.dir, rel)).equals(theirs)) report.deletedInPlugin.push(rel);
      continue;
    }
    const current = content(mine);
    // The renders the plugin's file equals (never edited), else the closest one: the file's base.
    const exact = bases.filter((r) => content(join(r.dir, rel)).equals(current));
    if (!atFloor && !exact[0]) {
      // New in the Starter code since the floor, and the plugin has a file there equal to no Starter version's: its own
      // or an edited hand copy, never merged against a version it may not have started from.
      if (!current.equals(theirs) || execBits(mine) !== execBits(theirsPath)) report.addedInBoth.push(rel);
      continue;
    }
    const base = exact[0] ? { ...exact[0], text: current } : closestBase(bases, rel, current)!;
    // The executable bit: take the target's when the plugin kept its base's (any equal render's). True when it changed.
    const fixMode = (): boolean => {
      const bits = execBits(mine);
      if (bits === execBits(theirsPath) || !(exact[0] ? exact : [base]).some((r) => execBits(join(r.dir, rel)) === bits)) return false;
      chmodSync(mine, (statSync(mine).mode & ~0o111 & 0o777) | execBits(theirsPath));
      return true;
    };
    if (current.equals(theirs)) {
      if (fixMode()) report.updated.push(rel);
      continue;
    }
    if (exact[0]) {
      writeFileSync(mine, theirs);
      fixMode();
      report.updated.push(rel);
      continue;
    }
    if (compareVersions(base.version, floor) > 0) report.newerBases[rel] = base.version;
    if (base.text.equals(theirs)) {
      // the plugin's edit already holds every Starter change to it
      if (fixMode()) report.updated.push(rel);
      continue;
    }
    if (isBinary(current) || isBinary(theirs) || isBinary(base.text)) {
      fixMode();
      report.binaryConflicts.push(rel);
      continue;
    }
    const { text, conflict } = mergeFile(scratch, current, base.text, theirs, labels(base.version));
    writeFileSync(mine, text);
    fixMode();
    (conflict ? report.conflicts : report.merged).push(rel);
  }
  return report;
}

/**
 * A warning for each CLI skill with no record in generated.json's `skills` that lacks a Starter file of its own which
 * `floor`, the render of generatedWith (the version such a skill is taken to be at), has. A generator before 0.23.0
 * kept no record, so the skill may have been added from an older Starter code, and the merge leaves such a file
 * missing as if the plugin had deleted it.
 */
export function unrecordedSkillWarnings(state: PluginState, floor: Render): string[] {
  const files = listFiles(floor.dir);
  const warnings: string[] = [];
  for (const { name } of state.skills) {
    if (state.skillVersions[name]) continue;
    const missing = files.filter((rel) => skillOf(rel, state) === name && !isSiteCode(rel, state) && !existsSync(join(state.root, rel)));
    if (!missing.length) continue;
    warnings.push(
      `skills/${name} has no record in generated.json's skills and lacks ${missing.join(", ")}, which the Starter code of ${floor.version} (generatedWith) has: ` +
        `it may have been added by a generator before 0.23.0, which kept no record, from an older Starter code. ` +
        `Set generated.json's skills.${name} to the generator version it was added with (from the skill's git history), ` +
        `reset the upgrade's changes if it made any (git reset --hard && git clean -fd), and run upgrade again.`,
    );
  }
  return warnings;
}

/**
 * After the merge: the plugin's drift-check workflow passes every login skill's session. The file is reported as merged
 * when this changed it. Returns what the maintainer must add when the lines have nowhere to go.
 */
export function wireLoginSessions(state: PluginState, report: MergeReport): string | undefined {
  if (state.layout !== "standalone") return undefined;
  const lines = state.skills.filter((s) => s.auth === "login").flatMap((s) => sessionEnv(state.plugin, s.name));
  const path = join(state.root, DRIFT_CHECK_FILE);
  const before = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (!wireSessions(state.root, lines)) return unwiredSessions(lines.filter((l) => !before.includes(`${l.split(":")[0]}:`)));
  const touched = [report.added, report.updated, report.merged, report.conflicts].some((list) => list.includes(DRIFT_CHECK_FILE));
  if (!touched && existsSync(path) && readFileSync(path, "utf8") !== before) report.merged.push(DRIFT_CHECK_FILE);
  return undefined;
}
