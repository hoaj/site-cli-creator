// bun scripts/browser-tests.ts [base-ref] [workflow]
// The tests that start Chrome take most of a run and test only the runtime, which every CLI skill has a copy of. CI runs
// them once for each version of it (with those tests, their helpers and the locked dependencies) that the base branch
// (default origin/main) does not have, so a pull request that leaves the runtime alone runs none. `workflow` is the CI
// workflow's path in the repo: a change to it (Bun's version) counts as a new version. Needs the base ref locally:
// check out with fetch-depth: 0. A browser test is one that names SITE_CLI_SKIP_BROWSER; `bun run test` sets it.
import { join } from "node:path";

const SWITCH = "SITE_CLI_SKIP_BROWSER";

/** A git command's output. It throws on any exit code but 0 and `also`: what git could not read is not nothing. */
function git(root: string, args: string[], also = 0): string {
  const p = Bun.spawnSync(["git", ...args], { cwd: root, stderr: "pipe" });
  if (p.exitCode !== 0 && p.exitCode !== also) throw new Error(`git ${args[0]} failed (${p.exitCode}): ${p.stderr.toString().trim()}`);
  return p.stdout.toString();
}

/** Each skill's browser tests at a commit. */
function browserTests(root: string, ref: string): Map<string, string[]> {
  const bySkill = new Map<string, string[]>();
  // exit 1: nothing found
  for (const line of git(root, ["grep", "-l", "-z", SWITCH, ref, "--", "skills/*/cli/tests/*.test.ts"], 1).split("\0")) {
    const m = /^skills\/([^/]+)\/cli\/(tests\/.+)$/s.exec(line.slice(ref.length + 1));
    if (m) bySkill.set(m[1]!, [...(bySkill.get(m[1]!) ?? []), m[2]!]);
  }
  return bySkill;
}

/** The locked version of each dependency the skill names itself. */
function locked(root: string, object: string): string[] {
  const lock = Bun.JSONC.parse(git(root, ["cat-file", "blob", object])) as any;
  return Object.keys(lock.workspaces?.[""]?.dependencies ?? {}).map((name) => String(lock.packages?.[name]?.[0]));
}

/** What a skill's browser tests depend on at a commit, as one text: equal for equal copies. Only skills that have a runtime or such tests. */
function versions(root: string, ref: string, workflow: string): Map<string, string> {
  const tests = browserTests(root, ref);
  const parts = new Map<string, string[]>();
  const ci = git(root, ["ls-tree", "--full-tree", ref, "--", workflow]);
  for (const line of git(root, ["ls-tree", "-r", "-z", ref, "--", "skills/"]).split("\0")) {
    const m = /^\S+ \S+ (\S+)\tskills\/([^/]+)\/cli\/(.+)$/s.exec(line);
    if (!m) continue;
    const [, object, skill, file] = m as unknown as [string, string, string, string];
    const of = parts.get(skill) ?? [ci];
    if (file === "bun.lock") of.push(...locked(root, object));
    else if (file === "src/main.ts" || file === "tests/helpers.ts" || file.startsWith("src/runtime/") || tests.get(skill)?.includes(file)) of.push(`${file} ${object}`);
    if (of.length > 1) parts.set(skill, of);
  }
  return new Map([...parts].flatMap(([skill, of]) => (tests.has(skill) || of.some((p) => p.startsWith("src/runtime/")) ? [[skill, of.join("\n")]] : [])));
}

/** The skills whose browser tests to run: one for each version HEAD has and the base does not (one that is not there has none). */
export function pending(root: string, base: string, workflow: string): string[] {
  const there = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `${base}^{commit}`], { cwd: root }).exitCode === 0;
  const known = new Set(there ? versions(root, base, workflow).values() : []);
  const head = [...versions(root, "HEAD", workflow)].sort();
  const tests = browserTests(root, "HEAD");
  for (const [skill] of head) if (!tests.has(skill)) throw new Error(`skills/${skill} has a runtime and no test that names ${SWITCH}`);
  return head.flatMap(([skill, version]) => (known.has(version) ? [] : (known.add(version), [skill])));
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
    const install = Bun.spawnSync([process.execPath, "install", "--frozen-lockfile"], { cwd: cli, stdio: ["ignore", "inherit", "inherit"] });
    if (install.exitCode !== 0) process.exit(1);
    if (!(await import(join(cli, "src/runtime/chrome.ts"))).findChrome().path) {
      console.error("browser-tests: Google Chrome is not installed, so they would all be skipped");
      process.exit(1);
    }
    const p = Bun.spawnSync([process.execPath, "test", ...files.map((f) => `./${f}`)], { cwd: cli, env: { ...process.env, [SWITCH]: "" }, stdio: ["ignore", "inherit", "inherit"] });
    if (p.exitCode !== 0) process.exit(1);
  }
}
