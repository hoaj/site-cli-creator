import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pending } from "../scripts/browser-tests";

const CI = ".github/workflows/ci.yml";
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function git(root: string, ...args: string[]) {
  const config = ["user.name=t", "user.email=t@example.com", "commit.gpgsign=false", "core.hooksPath=/dev/null"];
  const p = Bun.spawnSync(["git", ...config.flatMap((c) => ["-c", c]), ...args], { cwd: root });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
}
const write = (root: string, files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
};
const commit = (root: string) => {
  git(root, "add", "-A");
  git(root, "commit", "-q", "--allow-empty", "-m", "x");
};
const CHROME = "const skip = process.env.SITE_CLI_SKIP_BROWSER;\n";
const lock = (skill: string, zod = "4.0.0", indirect = "1.0.0") =>
  `{\n  "workspaces": {\n    "": {\n      "name": "${skill}",\n      "dependencies": { "zod": "^4.0.0", },\n    },\n  },\n  "packages": {\n    "zod": ["zod@${zod}", "", {}, "x"],\n    "hono": ["hono@${indirect}", "", {}, "x"],\n  }\n}\n`;
const skill = (name: string, runtime = "1") => {
  const cli = `skills/${name}/cli`;
  return {
    [`${cli}/src/main.ts`]: "main\n",
    [`${cli}/src/runtime/call.ts`]: `call ${runtime}\n`,
    [`${cli}/src/site.ts`]: `site ${name}\n`,
    [`${cli}/tests/helpers.ts`]: "helpers\n",
    [`${cli}/tests/browser.test.ts`]: CHROME,
    [`${cli}/tests/when.test.ts`]: `when ${name}\n`,
    [`${cli}/bun.lock`]: lock(name),
  };
};

/** A repo whose main has the skills a, b and c with one runtime, on a branch that made `change`. `prefix`: the plugin's folder. */
function pr(change: (root: string) => void, prefix = ""): string[] {
  const repo = mkdtempSync(join(tmpdir(), "browser-tests-"));
  roots.push(repo);
  const root = join(repo, prefix);
  git(repo, "init", "-q", "-b", "main");
  write(root, { ...skill("a"), ...skill("b"), ...skill("c"), "skills/shop-feedback/SKILL.md": "x" });
  write(repo, { [CI]: "ci\n" });
  commit(repo);
  git(repo, "checkout", "-q", "-b", "pr");
  change(root);
  commit(repo);
  return pending(root, "main", CI);
}
const changed = (files: Record<string, string>, prefix?: string) => pr((root) => write(root, files), prefix);
const X = (name: string, file: string) => `skills/${name}/cli/${file}`;

test("a pull request that leaves the runtime alone runs none", () => {
  expect(changed({})).toEqual([]);
  expect(changed({ [X("a", "src/site.ts")]: "v2", [X("a", "src/commands/x.ts")]: "x", [X("a", "tests/when.test.ts")]: "v2", [X("a", "package.json")]: "v2", "README.md": "v2", "server/x.ts": "x" })).toEqual([]);
});
for (const [what, file, text] of [
  ["a runtime file", "src/runtime/call.ts", "call 2\n"],
  ["a new runtime file", "src/runtime/new.ts", "new\n"],
  ["a runtime file in a folder", "src/runtime/a/b.ts", "new\n"],
  ["main.ts", "src/main.ts", "main 2\n"],
  ["the helpers", "tests/helpers.ts", "helpers 2\n"],
  ["a browser test", "tests/browser.test.ts", CHROME + "// 2\n"],
  ["a new browser test", "tests/login/chrome.test.ts", CHROME],
  ["a locked dependency", "bun.lock", lock("b", "4.1.0")],
] as const) {
  test(`${what} changed in one skill: that skill's run`, () => expect(changed({ [X("b", file)]: text })).toEqual(["b"]));
  test(`${what} changed alike in every skill: one skill's run`, () => {
    expect(changed(Object.fromEntries(["a", "b", "c"].map((s) => [X(s, file), file === "bun.lock" ? lock(s, "4.1.0") : text])))).toEqual(["a"]);
  });
}
test("a dependency's dependency is not the runtime's", () => expect(changed({ [X("b", "bun.lock")]: lock("b", "4.0.0", "1.1.0") })).toEqual([]));
test("a removed and a moved runtime file", () => {
  expect(pr((root) => rmSync(join(root, X("b", "src/runtime/call.ts"))))).toEqual(["b"]);
  expect(pr((root) => git(root, "mv", X("b", "src/runtime/call.ts"), X("b", "src/call.ts")))).toEqual(["b"]);
});
test("a new skill: none when main has its runtime, else its own", () => {
  expect(changed(skill("d"))).toEqual([]);
  expect(changed(skill("d", "2"))).toEqual(["d"]);
});
test("a skill that takes the runtime another has on main runs none", () => {
  const root = mkdtempSync(join(tmpdir(), "browser-tests-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  write(root, { ...skill("a", "2"), ...skill("b") });
  commit(root);
  git(root, "checkout", "-q", "-b", "pr");
  write(root, skill("b", "2"));
  commit(root);
  expect(pending(root, "main", CI)).toEqual([]);
});
test("an upgrade that leaves two versions runs each once", () => expect(changed({ ...skill("a", "2"), ...skill("b", "2"), ...skill("c", "3") })).toEqual(["a", "c"]));
test("a changed workflow, which names Bun's version, runs each version once", () => {
  expect(pr((root) => write(root, { [CI]: "ci 2\n", ...skill("c", "2") }))).toEqual(["a", "c"]);
});
test("a skill with no runtime has nothing to run", () => expect(changed({ [X("d", "src/main.ts")]: "main\n" })).toEqual([]));
test("what main changed after the branch left it is not the branch's", () => {
  const root = mkdtempSync(join(tmpdir(), "browser-tests-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  write(root, { ...skill("a"), "README.md": "1" });
  commit(root);
  git(root, "checkout", "-q", "-b", "pr");
  write(root, { "README.md": "2" });
  commit(root);
  git(root, "checkout", "-q", "main");
  write(root, skill("a", "2"));
  commit(root);
  git(root, "checkout", "-q", "pr");
  git(root, "merge", "-q", "--no-edit", "main");
  expect(pending(root, "main", CI)).toEqual([]);
});
test("a base that is not there, or has no skill, runs each version once", () => {
  const root = mkdtempSync(join(tmpdir(), "browser-tests-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  commit(root);
  git(root, "checkout", "-q", "-b", "pr");
  write(root, { ...skill("a"), ...skill("b") });
  commit(root);
  expect(pending(root, "main", CI)).toEqual(["a"]);
  expect(pending(root, "nope", CI)).toEqual(["a"]);
});
test("a plugin in a folder of its repo, beside another plugin", () => {
  const P = "plugins/shop";
  expect(changed({}, P)).toEqual([]);
  expect(changed({ [X("b", "src/runtime/call.ts")]: "call 2\n" }, P)).toEqual(["b"]);
  expect(pr((root) => write(join(root, "../other"), skill("z", "2")), P)).toEqual([]);
  expect(pr((root) => write(join(root, "../.."), { [CI]: "ci 2\n" }), P)).toEqual(["a"]);
});
test("a name with a space or a letter beyond ASCII", () => expect(changed({ [X("b", "src/runtime/å b.ts")]: "x" })).toEqual(["b"]));
test("a flag is a mistake, not a base: it runs none", () => {
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/browser-tests.ts"), "--help"], { stderr: "pipe" });
  expect(p.exitCode).toBe(2);
  expect(p.stderr.toString()).toStartWith("usage: bun scripts/browser-tests.ts");
});
const bare = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), "browser-tests-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  write(root, files);
  commit(root);
  return root;
};
test("what git cannot read is an error, never nothing to run", () => {
  const root = bare(skill("a"));
  const object = Bun.spawnSync(["git", "rev-parse", "HEAD:skills/a/cli/src"], { cwd: root }).stdout.toString().trim();
  rmSync(join(root, ".git/objects", object.slice(0, 2), object.slice(2)));
  expect(() => pending(root, "nope", CI)).toThrow("git");
  const none = mkdtempSync(join(tmpdir(), "browser-tests-"));
  roots.push(none);
  expect(() => pending(none, "main", CI)).toThrow("git");
});
test("a runtime with no browser test is an error: the switch may have been renamed", () => {
  const root = bare({ ...skill("a"), ...skill("b"), [X("b", "tests/browser.test.ts")]: "renamed\n" });
  expect(() => pending(root, "nope", CI)).toThrow("skills/b");
});
test("the first push to main: each version once", () => {
  expect(pending(bare({ ...skill("a"), ...skill("b"), ...skill("c", "2") }), "0".repeat(40), CI)).toEqual(["a", "c"]);
});
