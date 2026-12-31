#!/usr/bin/env bun
// bun tools/rename-segment.ts --skill-dir <dir> --task <slug> --from <path> --to <path>
// Renames a path segment across one Capture, <skill>/captures/<task>/: the shape files, their
// names and index.json, so the review of a Capture's paths is one command (reference/add-task.md,
// 2. Capture). In an API call's path a value the Capture saw stays :id (SPEC §3 step 2): a word
// takes its place only when another Capture of the skill holds it as a literal there.

import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { parseFlags, requireKebab } from "./lib/args";
import { writeJson } from "./lib/manifests";
import { EXPLORE, markers, mergeOperation, shapeFileNames, type CaptureEntry, type OperationShape } from "./lib/operation-shape";
import { fail, runTool } from "./lib/output";
import { isPunctuation } from "./lib/shape";

const USAGE = "bun tools/rename-segment.ts --skill-dir <dir> --task <slug> --from <path> --to <path>";

type PageSummary = { path: string; document?: string; operations: string[] };
type Index = {
  startPath?: string;
  wrote?: string;
  allowRead?: string[];
  pages?: PageSummary[];
  scriptFailed?: true;
  operations: CaptureEntry[];
};

const segmentsOf = (path: string) => path.split("/").slice(1);

function readIndex(file: string): Index {
  let index: Index;
  try {
    index = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    fail(`${file} is not JSON`);
  }
  if (!Array.isArray(index?.operations)) fail(`${file} lists no operations`);
  return index;
}

/** A page as index.json writes it: a path, or `host/path` for a page off the origin. */
function renamePage(page: string, from: string, to: string): string {
  if (page === from) return to;
  const slash = page.indexOf("/");
  return slash > 0 && page.slice(slash) === from ? `${page.slice(0, slash)}${to}` : page;
}

/** Whether another Capture of the skill, on the same host, holds `to[i]` as a literal where `to` has it. */
function heldElsewhere(captures: string, task: string, host: string, to: string[], i: number): boolean {
  return readdirSync(captures, { withFileTypes: true }).some((d) => {
    const file = join(captures, d.name, "index.json");
    if (!d.isDirectory() || d.name === task || !existsSync(file)) return false;
    let operations: CaptureEntry[];
    try {
      operations = JSON.parse(readFileSync(file, "utf8")).operations ?? [];
    } catch {
      return false;
    }
    return operations.some((e) => {
      if (e.kind !== "rest" || e.host !== host) return false;
      const other = segmentsOf(e.path);
      return other.length === to.length && other[i] === to[i] && other.every((s, j) => s === to[j] || s.startsWith(":") || to[j]!.startsWith(":"));
    });
  });
}

/** The shape file names of the renamed entries, unique against the files of the entries that keep theirs. */
function fileNames(entries: CaptureEntry[], renamed: Map<CaptureEntry, OperationShape>): Map<CaptureEntry, string> {
  const used = new Set(entries.filter((e) => !renamed.has(e)).map((e) => e.file.toLowerCase()));
  const names = new Map<CaptureEntry, string>();
  for (const [entry, shape] of renamed) {
    const prefixed = entry.file.startsWith(`${entry.host}-`);
    const [fresh] = shapeFileNames([shape], prefixed ? "" : entry.host);
    const base = fresh!.replace(/\.shape\.json$/, "");
    let name = `${base}.shape.json`;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}-${i}.shape.json`;
    used.add(name.toLowerCase());
    names.set(entry, name);
  }
  return names;
}

/** The files under captures/ that still hold one of `segments` in a path or in their name, from the skill's folder. */
function holding(skillDir: string, segments: string[]): string[] {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const inText = segments.map((s) => new RegExp(`/${escape(s)}(?=[/"?,]|$)`, "m"));
  // As shapeFileNames makes a segment path-safe.
  const inName = segments.map((s) => s.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "")).filter(Boolean);
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return walk(path);
      if (!name.endsWith(".json")) return [];
      const named = inName.some((s) => name.includes(`-${s}-`) || name.endsWith(`-${s}.shape.json`));
      const text = named ? "" : readFileSync(path, "utf8");
      return named || inText.some((r) => r.test(text)) ? [relative(skillDir, path).split(sep).join("/")] : [];
    });
  return walk(join(skillDir, "captures")).sort();
}

await runTool(async () => {
  const { values } = parseFlags(
    process.argv.slice(2),
    {
      "skill-dir": { type: "string", required: true, help: "the CLI skill's folder, holding captures/" },
      task: { type: "string", required: true, help: "the Task whose Capture to change: captures/<task>/ (explore for the explore Capture)" },
      from: { type: "string", required: true, help: "the path as captures/<task>/index.json writes it (/api/:id/clock)" },
      to: { type: "string", required: true, help: "the same path with the segment renamed; a value is :id" },
    },
    USAGE,
    0,
    [
      "A value the Capture saw stays :id in an API call's path: a word takes the place of :id (or of another word) there only when another Capture of the skill holds it as a literal in that place (SPEC §3 step 2). A literal may always become :id, and a page path or startPath may take back a word of --url.",
      "Renames every REST path in the Capture that equals --from: the shape file (operation, path, name) and index.json (the entry, pages, startPath, wrote, allowRead, the explore pages summary); two Operations that become one merge into the first; a page load and an API call to one path stay two (#271).",
    ],
  );
  const skillDir = resolve(values["skill-dir"]);
  if (!existsSync(skillDir)) fail(`no such skill dir: ${skillDir}`);
  const task = requireKebab("task", values.task);
  const { from, to } = values;
  if (!from.startsWith("/") || !to.startsWith("/")) fail("--from and --to must start with / (a path as index.json writes it)");
  if (/[?#\s]/.test(from + to)) fail("--from and --to are paths without ? or #");
  if (from === to) fail("nothing to rename: --from and --to are the same path");
  const before = segmentsOf(from);
  const after = segmentsOf(to);
  if (before.length !== after.length) fail("--from and --to must have the same number of segments");
  if (after.some((s) => s.startsWith(":") && s !== ":id" && s !== ":id.json")) fail("a value is :id in a Capture: name variables in the Contract, not here");

  const captures = join(skillDir, "captures");
  const dir = join(captures, task);
  const indexFile = join(dir, "index.json");
  if (!existsSync(indexFile)) fail(`no Capture in ${dir}: capture the Task first`);
  const index = readIndex(indexFile);
  if (index.scriptFailed) fail("this Capture's --script failed (its index.json says scriptFailed): capture the Task again first");

  const page = (p: string) => renamePage(p, from, to);
  const matched = index.operations.filter((e) => e.kind === "rest" && e.path === from);
  const pageMatched =
    index.operations.some((e) => (e.pages ?? []).some((p) => page(p) !== p)) ||
    index.startPath === from ||
    (index.pages ?? []).some((p) => page(p.path) !== p.path);
  if (!matched.length && !pageMatched) fail(`no path ${from} in captures/${task}/index.json (an Operation's path, a page or startPath)`);

  for (const entry of matched.filter((e) => !e.navigation)) {
    after.forEach((segment, i) => {
      if (segment === before[i] || segment.startsWith(":") || isPunctuation(segment)) return;
      if (heldElsewhere(captures, task, entry.host, after, i)) return;
      fail(
        `${entry.operation}: segment ${i + 1} of --to is a word in place of a value in an API path, and no other Capture of this skill holds it there (captures/*/index.json, same host). A value the Capture saw stays :id there (SPEC §3 step 2): leave it as it is`,
      );
    });
  }

  const readShape = (entry: CaptureEntry): OperationShape => {
    try {
      return JSON.parse(readFileSync(join(dir, entry.file), "utf8"));
    } catch {
      fail(`${entry.file} is listed in captures/${task}/index.json but missing or not JSON: capture the Task again`);
    }
  };

  // Every affected shape is read before any file is deleted or written.
  const shapes = new Map<CaptureEntry, OperationShape>();
  for (const e of matched) shapes.set(e, { ...readShape(e), operation: `${e.method} ${to}`, path: to });
  const removed = new Set<CaptureEntry>();
  const merged: { entry: CaptureEntry; removed: string[] }[] = [];
  const shapeFor = (e: CaptureEntry) => shapes.get(e) ?? readShape(e);
  // A page load (`document`, a form submission too) and an API call stay apart, as the Capture keys them (#271).
  // Not by `navigation`, which marks only a `document` read.
  const groupKey = (e: CaptureEntry) => `${e.method} ${e.host} ${shapeFor(e).resourceType === "document" ? "page" : "call"}`;
  const keys = new Set(matched.map(groupKey));
  for (const key of keys) {
    // Call order: index.json's.
    const [first, ...others] = index.operations.filter(
      (e) => e.kind === "rest" && (matched.includes(e) || e.path === to) && groupKey(e) === key,
    );
    if (!others.length) continue;
    let shape = shapeFor(first!);
    for (const other of others) {
      shape = mergeOperation(shape, shapeFor(other));
      shapes.delete(other);
      removed.add(other);
    }
    shapes.set(first!, shape);
    merged.push({ entry: first!, removed: others.map((e) => e.file) });
  }

  const survivors = index.operations.filter((e) => !removed.has(e));
  const names = fileNames(survivors, new Map(survivors.filter((e) => matched.includes(e)).map((e) => [e, shapes.get(e)!])));
  const stale = [...new Set([...matched, ...removed, ...merged.map((m) => m.entry)])].map((e) => e.file);

  const changed = new Set<string>();
  const set = <T>(field: string, old: T, next: T): T => {
    if (JSON.stringify(old) !== JSON.stringify(next)) changed.add(field);
    return next;
  };
  const renameOp = (name: string) => (name.endsWith(` ${from}`) && /^[A-Z]+ \//.test(name) ? `${name.slice(0, name.indexOf(" "))} ${to}` : name);

  if (index.startPath === from) index.startPath = set("startPath", index.startPath, to);
  for (const e of index.operations) if (e.pages) e.pages = set("pages", e.pages, [...new Set(e.pages.map(page))]);
  if (index.wrote !== undefined) index.wrote = set("wrote", index.wrote, [...new Set(index.wrote.split(", ").map(renameOp))].join(", "));
  if (index.allowRead) {
    // A flag is a path, a `<host>/path` or a `METHOD /path`: nothing with a / stands before the path it names.
    const flag = (f: string) => (f.endsWith(from) && !f.slice(0, -from.length).includes("/") ? `${f.slice(0, -from.length)}${to}` : f);
    index.allowRead = set("allowRead", index.allowRead, index.allowRead.map(flag));
  }
  if (index.pages) {
    const pages = new Map<string, PageSummary>();
    for (const p of index.pages) {
      const next: PageSummary = { ...p, path: page(p.path), ...(p.document ? { document: renameOp(p.document) } : {}), operations: [...new Set(p.operations.map(renameOp))] };
      const same = pages.get(next.path);
      if (!same) {
        pages.set(next.path, next);
        continue;
      }
      const document = same.document ?? next.document;
      pages.set(next.path, { path: same.path, ...(document ? { document } : {}), operations: [...new Set([...same.operations, ...next.operations])] });
    }
    index.pages = set("pages", index.pages, [...pages.values()]);
  }

  // The entry of a merged Operation is rebuilt as capture.ts builds one.
  const mergedEntry = (first: CaptureEntry, others: string[]): CaptureEntry => {
    const shape = shapes.get(first)!;
    const all = index.operations.filter((e) => e === first || others.includes(e.file));
    const pages = [...new Set(all.flatMap((e) => e.pages ?? []))];
    const { operation, kind, effect, method, host, path, seen, aborted } = shape;
    return { operation, kind, effect, ...markers(shape), method, host, path, file: names.get(first) ?? first.file, ...(pages.length ? { pages } : {}), seen, aborted };
  };
  index.operations = survivors.map((e) => {
    const m = merged.find((x) => x.entry === e);
    if (m) return mergedEntry(e, m.removed);
    const shape = matched.includes(e) ? shapes.get(e)! : undefined;
    return shape ? { ...e, operation: shape.operation, path: shape.path, file: names.get(e)! } : e;
  });

  for (const file of stale) rmSync(join(dir, file), { force: true });
  const written = new Map(survivors.filter((e) => shapes.has(e)).map((e) => [e, names.get(e) ?? e.file]));
  for (const [entry, file] of written) writeJson(join(dir, file), shapes.get(entry));
  writeJson(indexFile, index);

  const remaining = holding(
    skillDir,
    before.filter((s, i) => !s.startsWith(":") && s !== after[i] && s !== ""),
  );
  return {
    task,
    dir,
    renamed: [...written].map(([entry, file]) => ({ operation: shapes.get(entry)!.operation, file })),
    ...(merged.length ? { merged: merged.map((m) => ({ operation: shapes.get(m.entry)!.operation, file: written.get(m.entry)!, removed: m.removed })) } : {}),
    fields: ["startPath", "pages", "wrote", "allowRead"].filter((f) => changed.has(f)),
    ...(remaining.length
      ? {
          remaining,
          hints: [
            "These files still hold a segment this rename took out of a path: a path it did not match (a longer path, a WebSocket) or another Task's Capture. Where it is the same value, rename it there too (rename-segment.ts --task <that Task>), so no Capture keeps it (reference/add-task.md, 2. Capture).",
          ],
        }
      : {}),
  };
});
