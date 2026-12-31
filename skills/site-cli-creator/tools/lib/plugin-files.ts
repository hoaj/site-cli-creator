// What a plugin's own files say about it (its manifest and generated.json), as add-skill and upgrade read them
// and new writes them.
import { closeSync, existsSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { MANIFESTS, readJson } from "./manifests";
import { fail } from "./output";
import type { Layout, Tokens } from "./template";

export const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/** The plugin's name, version, repository (as written: see repoFromManifest) and description, from its Claude Code manifest. */
export function readManifest(dir: string): { plugin: string; version: string; repository: unknown; description: string } {
  const { name, version, repository, description } = readJson(join(dir, MANIFESTS.claude));
  if (typeof name !== "string" || typeof version !== "string") fail(`${MANIFESTS.claude} needs name and version`);
  return { plugin: name, version, repository, description: typeof description === "string" ? description : "" };
}

/** generated.json as new writes it. */
export type Generated = {
  /** The generator version new copied the Starter code from. */
  generatedWith: string;
  maintainer: string;
  /** The plugin's folder in its repo: "." or plugins/<plugin>. */
  pluginDir: string;
  tagPrefix: string;
  /** The generator version add-skill copied a skill's Starter code from, when not generatedWith. */
  skills?: Record<string, string>;
};

export const generatedPath = (dir: string): string => join(dir, "generated.json");

/** generated.json, or null when the plugin has none. One written before generator 0.9.0 has no pluginDir or tagPrefix: the root of its own repo. */
export function readGenerated(dir: string): (Partial<Generated> & Required<Pick<Generated, "pluginDir" | "skills">>) | null {
  if (!existsSync(generatedPath(dir))) return null;
  const raw = readJson(generatedPath(dir));
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const skills: Record<string, string> = {};
  if (raw.skills && typeof raw.skills === "object") {
    for (const [name, v] of Object.entries(raw.skills)) if (typeof v === "string" && SEMVER.test(v)) skills[name] = v;
  }
  return { generatedWith: text(raw.generatedWith), maintainer: text(raw.maintainer), pluginDir: text(raw.pluginDir) || ".", tagPrefix: text(raw.tagPrefix), skills };
}

export const layoutOf = (pluginDir: string): Layout => (pluginDir === "." ? "standalone" : "shared");

/**
 * The layout tokens as generated.json records them, for add-skill and upgrade: __PREFIX__ from `tagPrefix`
 * (without its `v`) and __PLUGIN_DIR__ from `pluginDir`, never from the plugin's name, which a rename changes
 * while its folder, tags and workflows keep theirs. Without them: the root of its own repo, tags `v…`.
 */
export function recordedLayout(generated: { pluginDir?: string; tagPrefix?: string } | null): Pick<Required<Tokens>, "PREFIX" | "PLUGIN_DIR"> & { layout: Layout } {
  const tagPrefix = generated?.tagPrefix ?? "v";
  if (!/^([a-z0-9-]*-)?v$/.test(tagPrefix)) fail(`generated.json's tagPrefix must be "v" or "<plugin>-v", got "${tagPrefix}"`);
  const pluginDir = generated?.pluginDir ?? ".";
  return { layout: layoutOf(pluginDir), PREFIX: tagPrefix.slice(0, -1), PLUGIN_DIR: pluginDir };
}

/** The tokens every part of the plugin is filled with, wherever it sits. The maintainer defaults to the repo's owner. */
export function pluginTokens(info: { plugin: string; repo: string; description: string; maintainer?: string }): Tokens {
  const owner = info.repo.split("/")[0] as string;
  return { PLUGIN: info.plugin, REPO: info.repo, OWNER: owner, DESCRIPTION: info.description, MAINTAINER: info.maintainer ?? owner };
}

/** Held while add-skill writes into the plugin, so parallel runs keep each other's entries in the files every skill shares. */
export const PLUGIN_LOCK = ".site-cli-creator.lock";
const LOCK_WAIT_MS = 10_000;

export function withPluginLock<T>(dir: string, fn: () => T): T {
  const path = join(dir, PLUGIN_LOCK);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(path, "wx"));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() > deadline) fail(`another add-skill run has held ${path} for 10 s. If none is running (one was killed), delete that file, and the killed run's skills/<skill>/ if it left one, and run again`);
      Bun.sleepSync(50);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(path, { force: true });
  }
}
