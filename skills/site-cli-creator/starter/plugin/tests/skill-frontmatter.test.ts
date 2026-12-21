// Agent hosts read a SKILL.md's frontmatter as YAML, and skip or cut a skill whose frontmatter is not valid. Fix a
// failure by putting the description in double quotes, on one line, with \" for a double quote inside it.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Why YAML does not read the description as it is written; null when it does. */
export function problem(md: string): string | null {
  const block = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(md)?.[1];
  if (block === undefined) return "no frontmatter";
  let description: unknown;
  try {
    description = (Bun.YAML.parse(block) as { description?: unknown } | null)?.description;
  } catch (e) {
    return `not valid YAML (${(e as Error).message}): put the description in double quotes, with \\" for a double quote inside it`;
  }
  if (typeof description !== "string" || !description.trim()) return "no description";
  // Without quotes, " #" starts a comment: YAML reads only what is before it.
  const written = /^description: *([^"'>|\s].*?)\s*$/m.exec(block)?.[1];
  return written !== undefined && written !== description ? "YAML reads only a part of the description: put it in double quotes" : null;
}

const skill = (description: string) => `---\nname: demo\ndescription: ${description}\n---\n\n# demo\n`;

test("a colon and a space, or a space and a #, need quotes", () => {
  expect(problem(skill("Use when the user asks, on example.com (/today)."))).toBe(null);
  expect(problem(skill("Reads the calendar on example.com: each event"))).toContain("not valid YAML");
  expect(problem(skill("Use for issue #3"))).toContain("only a part");
  expect(problem(skill(String.raw`"Reads \"What's on\" on example.com: each event, issue #3"`))).toBe(null);
  expect(problem("# demo\n")).toBe("no frontmatter");
  expect(problem("---\nname: demo\n---\n")).toBe("no description");
});

test("every skill's frontmatter is YAML that reads as it is written", () => {
  // In the generator's starter/ folder there are no skills yet.
  const skills = join(import.meta.dir, "../skills");
  const files = existsSync(skills) ? readdirSync(skills).map((s) => `${s}/SKILL.md`).filter((f) => existsSync(join(skills, f))) : [];
  const problems = files.map((f) => [f, problem(readFileSync(join(skills, f), "utf8"))]).filter(([, p]) => p);
  expect(problems).toEqual([]);
});
