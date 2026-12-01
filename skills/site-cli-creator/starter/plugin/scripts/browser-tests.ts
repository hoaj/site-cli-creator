// bun scripts/browser-tests.ts [base-ref] [workflow]
// The tests that start Chrome take most of a run and test only the runtime, which every CLI skill has a copy of. CI runs
// them once for each version of it (with those tests, their helpers and the locked dependencies) that the base branch
// (default origin/main) does not have, so a pull request that leaves the runtime alone runs none. `workflow` is the CI
// workflow's path in the repo: a change to it (Bun's version) counts as a new version. Needs the base ref locally:
// check out with fetch-depth: 0. A browser test is one that names SITE_CLI_SKIP_BROWSER; `bun run test` sets it.
import { join } from "node:path";

const SWITCH = "SITE_CLI_SKIP_BROWSER";

/** A git command's output; null when it fails, as `grep` does when it finds nothing. */
const git = (root: string, ...args: string[]): string | null => {
  const p = Bun.spawnSync(["git", ...args], { cwd: root, stderr: "ignore" });
  return p.exitCode === 0 ? p.stdout.toString() : null;
};

/** Each skill's browser tests at a commit. */
function browserTests(root: string, ref: string): Map<string, string[]> {
  const bySkill = new Map<string, string[]>();
  for (const line of (git(root, "grep", "-l", "-z", SWITCH, ref, "--", "skills/*/cli/tests/*.test.ts") ?? "").split("\0")) {
    const m = /^skills\/([^/]+)\/cli\/(tests\/.+)$/s.exec(line.slice(ref.length + 1));
    if (m) bySkill.set(m[1]!, [...(bySkill.get(m[1]!) ?? []), m[2]!]);
  }
  return bySkill;
}

/** The locked version of each dependency the skill names itself. */
function locked(root: string, ref: string, skill: string): string[] {
  const lock = Bun.JSONC.parse(git(root, "show", `${ref}:./skills/${skill}/cli/bun.lock`) ?? "{}") as any;
  return Object.keys(lock.workspaces?.[""]?.dependencies ?? {}).map((name) => String(lock.packages?.[name]?.[0]));
}

/** What a skill's browser tests depend on at a commit, as one text: equal for equal copies. Only skills that have such tests. */
function versions(root: string, ref: string, workflow: string): Map<string, string> {
  const tests = browserTests(root, ref);
  const parts = new Map([...tests.keys()].map((skill) => [skill, [git(root, "rev-parse", `${ref}:${workflow}`) ?? "", ...locked(root, ref, skill)]]));
  for (const line of (git(root, "ls-tree", "-r", "-z", ref, "--", "skills/") ?? "").split("\0")) {
    const m = /^(.*)\tskills\/([^/]+)\/cli\/(.+)$/s.exec(line);
    if (!m) continue;
    const [, object, skill, file] = m as unknown as [string, string, string, string];
    if (file === "src/main.ts" || file === "tests/helpers.ts" || file.startsWith("src/runtime/") || tests.get(skill)?.includes(file)) parts.get(skill)?.push(`${file} ${object}`);
  }
  return new Map([...parts].map(([skill, p]) => [skill, p.join("\n")]));
}

/** The skills whose browser tests to run: one for each version HEAD has and the base does not. */
export function pending(root: string, base: string, workflow: string): string[] {
  const known = new Set(versions(root, base, workflow).values());
  return [...versions(root, "HEAD", workflow)].sort().flatMap(([skill, version]) => (known.has(version) ? [] : (known.add(version), [skill])));
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const [base = "origin/main", workflow = ".github/workflows/ci.yml"] = process.argv.slice(2);
  if (base.startsWith("-")) {
    console.error("usage: bun scripts/browser-tests.ts [base-ref] [workflow]   (starts Chrome: CI runs it)");
    process.exit(2);
  }
  const skills = pending(root, base, workflow);
  if (!skills.length) console.log(`browser-tests: ${base} has every version of the runtime, none to run`);
  for (const skill of skills) {
    const cli = join(root, "skills", skill, "cli");
    const files = browserTests(root, "HEAD").get(skill)!;
    console.log(`browser-tests: ${skill}: ${files.join(" ")}`);
    if (!(await import(join(cli, "src/runtime/chrome.ts"))).findChrome().path) {
      console.error("browser-tests: Google Chrome is not installed, so they would all be skipped");
      process.exit(1);
    }
    const p = Bun.spawnSync([process.execPath, "test", ...files.map((f) => `./${f}`)], { cwd: cli, env: { ...process.env, [SWITCH]: "" }, stdio: ["ignore", "inherit", "inherit"] });
    if (p.exitCode !== 0) process.exit(1);
  }
}
