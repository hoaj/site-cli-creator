import { describe, expect, test } from "bun:test";
import { markStalePrs, STATUS_CONTEXT } from "../scripts/stale-prs";

const manifest = (version: string) => Buffer.from(JSON.stringify({ name: "p", version })).toString("base64");

function fakeGh(pulls: { number: number; headRefOid: string; version?: string; files?: string[] }[], manifestPath = ".claude-plugin/plugin.json") {
  const calls: string[][] = [];
  const run = async (cmd: string[]) => {
    calls.push(cmd);
    if (cmd[1] === "pr" && cmd[2] === "list") return JSON.stringify(pulls.map(({ number, headRefOid }) => ({ number, headRefOid })));
    // the files as GitHub lists them, a moved one's old path too
    const of = /^repos\/acme\/p\/pulls\/(\d+)\/files$/.exec(cmd[3] ?? "");
    if (of) return `${(pulls.find((p) => p.number === Number(of[1]))!.files ?? ["skills/a/SKILL.md"]).map((f) => `${f}\n`).join("")}`;
    const prefix = `repos/acme/p/contents/${manifestPath}?ref=`;
    const contents = cmd[2]?.startsWith(prefix) ? [cmd[2], cmd[2].slice(prefix.length)] : null;
    if (contents) {
      const pr = pulls.find((p) => p.headRefOid === contents[1]);
      if (!pr?.version) throw new Error("HTTP 404");
      return `${manifest(pr.version)}\n`;
    }
    if (cmd[2] === "--method") return "{}";
    throw new Error(`unexpected ${cmd.join(" ")}`);
  };
  return { run, calls };
}

describe("markStalePrs", () => {
  test("a PR whose version is not above main's gets a failing status on its head; the others are left alone", async () => {
    const gh = fakeGh([
      { number: 7, headRefOid: "aaa", version: "0.1.1" }, // collided with the PR that just merged
      { number: 8, headRefOid: "bbb", version: "0.2.0" }, // still above
      { number: 9, headRefOid: "ccc", version: "0.1.0" }, // below
      { number: 10, headRefOid: "ddd" }, // no manifest at its head
    ]);
    const stale = await markStalePrs({ repo: "acme/p", base: "main", mainVersion: "0.1.1" }, gh.run, () => {});
    expect(stale).toEqual([7, 9]);
    const statuses = gh.calls.filter((c) => c[2] === "--method");
    expect(statuses.map((c) => c[4])).toEqual(["repos/acme/p/statuses/aaa", "repos/acme/p/statuses/ccc"]);
    expect(statuses[0]).toContain("state=failure");
    expect(statuses[0]).toContain(`context=${STATUS_CONTEXT}`);
    expect(statuses[0]!.find((a) => a.startsWith("description="))).toBe("description=version 0.1.1 is not above main's 0.1.1: rebase on main and bump again");
  });

  test("a plugin in a folder of a shared repo: only PRs that change the folder are compared, by the folder's manifest", async () => {
    const gh = fakeGh(
      [
        { number: 7, headRefOid: "aaa", version: "0.3.1", files: ["plugins/logbuy/skills/logbuy/SKILL.md"] }, // stale
        { number: 8, headRefOid: "bbb", version: "0.3.1", files: ["plugins/other/README.md", "README.md"] }, // not logbuy's
        { number: 9, headRefOid: "ccc", version: "0.4.0", files: ["plugins/logbuy/.claude-plugin/plugin.json"] }, // above
        { number: 10, headRefOid: "ddd", version: "0.3.1", files: ["plugins/logbuyer/x"] }, // a folder that only starts alike
      ],
      "plugins/logbuy/.claude-plugin/plugin.json",
    );
    const stale = await markStalePrs({ repo: "acme/p", base: "main", mainVersion: "0.3.1", dir: "plugins/logbuy/" }, gh.run, () => {});
    expect(stale).toEqual([7]);
    expect(gh.calls[0]!.at(-1)).toBe("number,headRefOid");
    expect(gh.calls.filter((c) => c[2]?.includes("/contents/")).map((c) => c[2])).toEqual([
      "repos/acme/p/contents/plugins/logbuy/.claude-plugin/plugin.json?ref=aaa",
      "repos/acme/p/contents/plugins/logbuy/.claude-plugin/plugin.json?ref=bbb",
      "repos/acme/p/contents/plugins/logbuy/.claude-plugin/plugin.json?ref=ccc",
      "repos/acme/p/contents/plugins/logbuy/.claude-plugin/plugin.json?ref=ddd",
    ]);
  });

  test("--dir . (a plugin at its repo's root) compares every PR by the root manifest", async () => {
    const gh = fakeGh([{ number: 7, headRefOid: "aaa", version: "0.1.0" }]);
    expect(await markStalePrs({ repo: "acme/p", base: "main", mainVersion: "0.1.0", dir: "." }, gh.run, () => {})).toEqual([7]);
  });

  test("a PR that changes only what is not released needs no bump; one that changes anything else does", async () => {
    const gh = fakeGh([
      { number: 7, headRefOid: "aaa", version: "0.1.0", files: ["tests/x.test.ts", "scripts/x.ts", "skills/a/cli/tests/x.test.ts", ".github/workflows/ci.yml"] },
      { number: 8, headRefOid: "bbb", version: "0.1.0", files: ["tests/x.test.ts", "skills/a/cli/src/day.ts"] },
      { number: 9, headRefOid: "ccc", version: "0.1.0", files: [".github/workflows/release.yml"] },
      { number: 10, headRefOid: "ddd", version: "0.1.0", files: [".github/plugin/plugin.json"] },
      { number: 11, headRefOid: "eee", version: "0.1.0", files: [] },
      { number: 12, headRefOid: "fff", version: "0.1.0", files: ["scripts/day.ts", "skills/a/cli/src/day.ts"] }, // moved
      { number: 13, headRefOid: "999", version: "0.1.0", files: ["scripts/versions.ts"] }, // the rule itself
    ]);
    expect(await markStalePrs({ repo: "acme/p", base: "main", mainVersion: "0.1.0" }, gh.run, () => {})).toEqual([8, 9, 10, 11, 12, 13]);
    expect(gh.calls.find((c) => c[3]?.endsWith("/files"))).toEqual(["gh", "api", "--paginate", "repos/acme/p/pulls/7/files", "--jq", ".[] | .filename, (.previous_filename // empty)"]);
  });

  test("only a PR whose version is not above is asked for its files", async () => {
    const gh = fakeGh([{ number: 7, headRefOid: "aaa", version: "0.2.0", files: ["skills/a/SKILL.md"] }]);
    expect(await markStalePrs({ repo: "acme/p", base: "main", mainVersion: "0.1.0" }, gh.run, () => {})).toEqual([]);
    expect(gh.calls.filter((c) => c[3]?.endsWith("/files"))).toEqual([]);
  });

  test("in a shared repo: the plugin's own tests/ and others' files need no bump, its release workflow does", async () => {
    const gh = fakeGh([
      { number: 7, headRefOid: "aaa", version: "0.1.0", files: ["plugins/p/tests/x.test.ts", "plugins/other/skills/x/SKILL.md", ".github/workflows/other-release.yml"] },
      { number: 8, headRefOid: "bbb", version: "0.1.0", files: ["plugins/p/tests/x.test.ts", ".github/workflows/p-release.yml"] },
      { number: 9, headRefOid: "ccc", version: "0.1.0", files: [".github/workflows/p-ci.yml"] },
      { number: 10, headRefOid: "ddd", version: "0.1.0", files: ["plugins/p/tests/x.ts", "plugins/p/skills/a/cli/src/x.ts"] },
    ], "plugins/p/.claude-plugin/plugin.json");
    expect(await markStalePrs({ repo: "acme/p", base: "main", mainVersion: "0.1.0", dir: "plugins/p" }, gh.run, () => {})).toEqual([8, 10]);
  });

  test("no open PRs: nothing to do", async () => {
    const gh = fakeGh([]);
    expect(await markStalePrs({ repo: "acme/p", base: "main", mainVersion: "1.0.0" }, gh.run, () => {})).toEqual([]);
    expect(gh.calls).toHaveLength(1);
  });
});
