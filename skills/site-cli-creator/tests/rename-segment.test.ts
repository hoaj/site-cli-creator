import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTool, toolPath } from "./tool";

const RENAME = toolPath("rename-segment");
const HOST = "www.shop.example";
const work = mkdtempSync(join(tmpdir(), "rename-segment-test-"));

afterAll(() => rmSync(work, { recursive: true, force: true }));

type Entry = { operation: string; file: string; fields?: string[]; seen?: number; pages?: string[]; navigation?: true; form?: true; host?: string };

/** A Capture as capture.ts writes one: a shape file per entry, and index.json listing them. */
function plant(skill: string, task: string, index: Record<string, unknown>, entries: Entry[]): string {
  const dir = join(skill, "captures", task);
  mkdirSync(dir, { recursive: true });
  const operations = entries.map((e) => {
    const [method, path] = e.operation.split(" ") as [string, string];
    const host = e.host ?? HOST;
    const marks = e.navigation ? { navigation: true, html: true } : {};
    const fields = Object.fromEntries((e.fields ?? []).map((f) => [f, { type: "string" }]));
    const seen = e.seen ?? 1;
    // A form submission is a `document` write: the recorder marks only a `document` read `navigation`.
    const effect = e.form ? "write" : "read";
    const shape = {
      operation: e.operation, kind: "rest", effect, ...marks, resourceType: e.navigation || e.form ? "document" : "fetch", host, method, path, request: { headers: {} },
      responses: [{ status: 200, contentType: "application/json", body: { kind: "json", shape: { type: "object", fields } } }], seen, aborted: 0,
    };
    writeFileSync(join(dir, e.file), `${JSON.stringify(shape, null, 2)}\n`);
    return { operation: e.operation, kind: "rest", effect, ...marks, method, host, path, file: e.file, ...(e.pages ? { pages: e.pages } : {}), seen, aborted: 0 };
  });
  writeFileSync(join(dir, "index.json"), `${JSON.stringify({ ...index, operations }, null, 2)}\n`);
  return dir;
}

/** Every file of a skill's Captures and its text, to tell that nothing changed. */
function snapshot(skill: string): Record<string, string> {
  const captures = join(skill, "captures");
  return Object.fromEntries(
    readdirSync(captures).sort().flatMap((task) => readdirSync(join(captures, task)).sort().map((f) => [`${task}/${f}`, readFileSync(join(captures, task, f), "utf8")])),
  );
}

const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const rename = (skill: string, task: string, from: string, to: string) => runTool(RENAME, ["--skill-dir", skill, "--task", task, "--from", from, "--to", to]);

describe("rename-segment.ts", () => {
  test("a literal becomes :id in its shape file, the file's name and every index.json field; other Captures still holding it are listed (#270)", () => {
    const skill = join(work, "literal");
    const clock: Entry = { operation: "GET /api/shelf/clock", file: "GET-api-shelf-clock.shape.json", pages: ["/items"] };
    const dir = plant(skill, "item-show", { task: "item-show", startPath: "/items", write: true, wrote: "POST /api/shelf/clock", allowRead: ["/api/shelf/clock"] }, [
      clock,
      { operation: "GET /api/items/:id", file: "GET-api-items-id.shape.json" },
    ]);
    const list = plant(skill, "item-list", { task: "item-list", startPath: "/items", write: false }, [clock]);
    const before = readJson(join(dir, "index.json"));
    const other = readFileSync(join(list, "index.json"), "utf8");
    const r = rename(skill, "item-show", "/api/shelf/clock", "/api/:id/clock");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(r.out.renamed).toEqual([{ operation: "GET /api/:id/clock", file: "GET-api-id-clock.shape.json" }]);
    expect(r.out.fields).toEqual(["wrote", "allowRead"]);
    expect(existsSync(join(dir, "GET-api-shelf-clock.shape.json"))).toBe(false);
    expect(readJson(join(dir, "GET-api-id-clock.shape.json"))).toMatchObject({ operation: "GET /api/:id/clock", path: "/api/:id/clock" });
    const index = readJson(join(dir, "index.json"));
    expect(index.operations[0]).toMatchObject({ operation: "GET /api/:id/clock", path: "/api/:id/clock", file: "GET-api-id-clock.shape.json" });
    expect(index.operations[1]).toEqual(before.operations[1]);
    expect(index.wrote).toBe("POST /api/:id/clock");
    expect(index.allowRead).toEqual(["/api/:id/clock"]);
    expect(readFileSync(join(list, "index.json"), "utf8")).toBe(other);
    expect(r.out.remaining).toEqual(["captures/item-list/GET-api-shelf-clock.shape.json", "captures/item-list/index.json"]);
    expect(r.out.hints[0]).toContain("--task");
  }, 30_000);

  test("a page path takes back a word with no other Capture, in pages, startPath and the explore summary (#270)", () => {
    const skill = join(work, "page");
    const pages = ["/:id/events"];
    const dir = plant(skill, "explore", { task: "explore", explore: true, startPath: "/:id/events", write: false, pages: [{ path: "/:id/events", document: "GET /:id/events", operations: ["GET /api/events"] }] }, [
      { operation: "GET /:id/events", file: "GET-id-events.shape.json", navigation: true, pages },
      { operation: "GET /api/events", file: "GET-api-events.shape.json", pages },
    ]);
    const r = rename(skill, "explore", "/:id/events", "/groups/events");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(r.out.renamed).toEqual([{ operation: "GET /groups/events", file: "GET-groups-events.shape.json" }]);
    expect(r.out.fields).toEqual(["startPath", "pages"]);
    expect(r.out.remaining).toBeUndefined();
    const index = readJson(join(dir, "index.json"));
    expect(index.startPath).toBe("/groups/events");
    expect(index.operations.map((e: any) => e.pages)).toEqual([["/groups/events"], ["/groups/events"]]);
    expect(index.pages).toEqual([{ path: "/groups/events", document: "GET /groups/events", operations: ["GET /api/events"] }]);
  }, 30_000);

  test("in an API path, :id becomes a word only when another Capture of the skill holds it there; otherwise nothing changes (#270)", () => {
    const skill = join(work, "evidence");
    plant(skill, "a", { task: "a", write: false }, [{ operation: "GET /api/:id/clock", file: "GET-api-id-clock.shape.json" }]);
    const elsewhere: Entry = { operation: "GET /api/shelf/clock", file: "api.other.example-GET-api-shelf-clock.shape.json", host: "api.other.example" };
    plant(skill, "b", { task: "b", write: false }, [elsewhere]);
    const before = snapshot(skill);
    const refused = rename(skill, "a", "/api/:id/clock", "/api/shelf/clock");
    expect(refused.code).toBe(1);
    expect(refused.out.error.message).toContain("no other Capture of this skill holds it there");
    expect(snapshot(skill)).toEqual(before);
    plant(skill, "b", { task: "b", write: false }, [elsewhere, { operation: "GET /api/shelf/clock", file: "GET-api-shelf-clock.shape.json" }]);
    const r = rename(skill, "a", "/api/:id/clock", "/api/shelf/clock");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(r.out.renamed[0].operation).toBe("GET /api/shelf/clock");
    // Punctuation is no value: it needs no other Capture.
    plant(skill, "c", { task: "c", write: false }, [{ operation: "POST /1/indexes/:id/queries", file: "POST-1-indexes-id-queries.shape.json" }]);
    const star = rename(skill, "c", "/1/indexes/:id/queries", "/1/indexes/*/queries");
    expect(star.code, JSON.stringify(star.out) + star.stderr).toBe(0);
  }, 30_000);

  test("two Operations that become one merge into the first's entry and file (#270)", () => {
    const skill = join(work, "merge");
    const dir = plant(skill, "m", { task: "m", write: false }, [
      { operation: "GET /api/items/:id", file: "GET-api-items-id.shape.json", fields: ["id", "name"], seen: 2, pages: ["/items"] },
      { operation: "GET /api/items/main", file: "GET-api-items-main.shape.json", fields: ["id", "price"], pages: ["/items"] },
    ]);
    const r = rename(skill, "m", "/api/items/main", "/api/items/:id");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(r.out.merged).toEqual([{ operation: "GET /api/items/:id", file: "GET-api-items-id.shape.json", removed: ["GET-api-items-main.shape.json"] }]);
    const index = readJson(join(dir, "index.json"));
    expect(index.operations).toHaveLength(1);
    expect(index.operations[0]).toMatchObject({ file: "GET-api-items-id.shape.json", seen: 3, pages: ["/items"] });
    expect(existsSync(join(dir, "GET-api-items-main.shape.json"))).toBe(false);
    const shape = readJson(join(dir, "GET-api-items-id.shape.json")).responses[0].body.shape;
    expect(Object.keys(shape.fields).sort()).toEqual(["id", "name", "price"]);
    expect([...shape.optional].sort()).toEqual(["name", "price"]);
  }, 30_000);

  test("a page load and an API call that become one path stay two entries and two files (#271)", () => {
    const summary = (dir: string) => readJson(join(dir, "index.json")).operations.map((e: any) => [e.operation, e.navigation === true, e.file]);
    const skill = join(work, "apart");
    const dir = plant(skill, "a", { task: "a", write: false }, [
      { operation: "GET /items/:id", file: "GET-items-id.shape.json", navigation: true },
      { operation: "GET /items/shelf", file: "GET-items-shelf.shape.json", fields: ["id"] },
    ]);
    const r = rename(skill, "a", "/items/shelf", "/items/:id");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(r.out.merged).toBeUndefined();
    expect(r.out.renamed).toEqual([{ operation: "GET /items/:id", file: "GET-items-id-2.shape.json" }]);
    expect(summary(dir)).toEqual([["GET /items/:id", true, "GET-items-id.shape.json"], ["GET /items/:id", false, "GET-items-id-2.shape.json"]]);
    expect(readJson(join(dir, "GET-items-id.shape.json")).resourceType).toBe("document");
    const call = readJson(join(dir, "GET-items-id-2.shape.json"));
    expect(call.resourceType).toBe("fetch");
    expect(call.navigation).toBeUndefined();
    expect(existsSync(join(dir, "GET-items-shelf.shape.json"))).toBe(false);

    const reverse = join(work, "apart-page");
    const other = plant(reverse, "b", { task: "b", write: false }, [
      { operation: "GET /items/:id", file: "GET-items-id.shape.json", fields: ["id"] },
      { operation: "GET /items/shelf", file: "GET-items-shelf.shape.json", navigation: true },
    ]);
    const back = rename(reverse, "b", "/items/shelf", "/items/:id");
    expect(back.code, JSON.stringify(back.out) + back.stderr).toBe(0);
    expect(back.out.merged).toBeUndefined();
    expect(summary(other)).toEqual([["GET /items/:id", false, "GET-items-id.shape.json"], ["GET /items/:id", true, "GET-items-id-2.shape.json"]]);
  }, 30_000);

  test("a form submission and a fetch POST that become one path stay two entries and two files (#271)", () => {
    const skill = join(work, "apart-form");
    const dir = plant(skill, "a", { task: "a", write: true }, [
      { operation: "POST /items/:id", file: "POST-items-id.shape.json", form: true },
      { operation: "POST /items/shelf", file: "POST-items-shelf.shape.json", fields: ["id"] },
    ]);
    const r = rename(skill, "a", "/items/shelf", "/items/:id");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(r.out.merged).toBeUndefined();
    expect(r.out.renamed).toEqual([{ operation: "POST /items/:id", file: "POST-items-id-2.shape.json" }]);
    expect(readJson(join(dir, "index.json")).operations.map((e: any) => e.file)).toEqual(["POST-items-id.shape.json", "POST-items-id-2.shape.json"]);
    expect(readJson(join(dir, "POST-items-id.shape.json")).resourceType).toBe("document");
    expect(readJson(join(dir, "POST-items-id-2.shape.json")).resourceType).toBe("fetch");
  }, 30_000);

  test("refusals change nothing (#270)", () => {
    const skill = join(work, "refused");
    const entry: Entry = { operation: "GET /api/shelf/clock", file: "GET-api-shelf-clock.shape.json" };
    plant(skill, "a", { task: "a", write: false }, [entry]);
    plant(skill, "failed", { task: "failed", write: false, scriptFailed: true }, [entry]);
    const before = snapshot(skill);
    for (const [task, from, to, message] of [
      ["a", "/api/shelf/clock", "/api/shelf/clock", "nothing to rename"],
      ["a", "/a/b", "/a", "the same number of segments"],
      ["a", "/api/shelf/clock", "/api/:name/clock", ":id"],
      ["a", "api/x", "/api/x", "must start with /"],
      ["a", "/x", "/a?b", "? or #"],
      ["a", "/api/none", "/api/:id", "no path"],
      ["none", "/api/shelf", "/api/:id", "no Capture"],
      ["failed", "/api/shelf/clock", "/api/:id/clock", "--script failed"],
    ] as const) {
      const r = rename(skill, task, from, to);
      expect(r.code, `${from} ${to}`).toBe(1);
      expect(r.out.error.message).toContain(message);
    }
    expect(snapshot(skill)).toEqual(before);
  }, 30_000);

  test("--help lists its flags", () => {
    const r = runTool(RENAME, ["--help"]);
    expect(r.code).toBe(0);
    expect(Object.keys(r.out.flags)).toEqual(["--skill-dir", "--task", "--from", "--to"]);
  });
});
