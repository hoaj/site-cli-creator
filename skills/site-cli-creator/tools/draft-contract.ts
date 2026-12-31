#!/usr/bin/env bun
// bun tools/draft-contract.ts <shape.json> [--name <op>] [--out <file.ts>]
// Prints {"operation", "file", "source"}: a draft src/operations/<name>.ts with a
// Zod response schema covering every captured field. The same Operation captured
// for other Tasks of the skill (captures/*/) is merged in, so a field seen as a
// string in one Capture and null in another drafts as nullable. The explore Capture
// (captures/explore/) never is: once fix re-captures a Task, its shapes are old.
// A REST call seen at several depths (a literal prefix, then only `:id` segments)
// whose 2xx answers match is folded into one `:path+` draft (#312).
// A REST shape on another host of the site's domain drafts rest.host and rest.sends, read
// against the skill's cli/src/site.ts (its origin and its headers); a REST shape in a skill
// fails when that site.ts does not import (#263).
// With --out, writes it there (never over an existing file) instead of printing the source.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseFlags } from "./lib/args";
import { answerSignature, answersAlike, CALL_SUFFIX, contractName, draftedEffect, draftOperation, operationFileName, type DraftSite } from "./lib/draft";
import { EXPLORE, failedCapture, isCallFile, mergeOperation, pageLoad, type OperationShape } from "./lib/operation-shape";
import { fail, runTool } from "./lib/output";
import { parseJson } from "./lib/shape";

const USAGE = "bun tools/draft-contract.ts <shape.json> [--name <op>] [--out <file.ts>]";

/** A Capture shape file, or null for anything else: unreadable (a directory, no access), no JSON, or another shape. */
function parseShape(path: string): OperationShape | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const parsed = parseJson(text);
  const shape = parsed.ok ? (parsed.value as any) : null;
  if (!shape || typeof shape.operation !== "string" || !Array.isArray(shape.responses) || !shape.request) return null;
  return shape as OperationShape;
}

function readShape(path: string): OperationShape {
  if (!existsSync(path)) fail(`no such shape file: ${path}`);
  const shape = parseShape(path);
  if (!shape) fail(`not a Capture shape file: ${path}`);
  return shape;
}

/**
 * The same Operation (name, kind, host) in the skill's other Captures: captures/<task>/*.shape.json.
 * Never captures/explore/: each Task chosen from it has its own copy, which fix keeps current. Nor a failed Capture.
 */
function sameOperationElsewhere(path: string, shape: OperationShape): { files: string[]; shapes: OperationShape[] } {
  const taskDir = dirname(path);
  const captures = dirname(taskDir);
  if (basename(captures) !== "captures") return { files: [], shapes: [] };
  const files: string[] = [];
  const shapes: OperationShape[] = [];
  for (const task of readdirSync(captures, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    const dir = join(captures, task);
    if (dir === taskDir || task === EXPLORE || failedCapture(dir) !== undefined) continue;
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".shape.json")).sort()) {
      const other = parseShape(join(dir, f));
      if (other && other.operation === shape.operation && other.kind === shape.kind && other.host === shape.host && pageLoad(other) === pageLoad(shape)) {
        files.push(`captures/${task}/${f}`);
        shapes.push(other);
      }
    }
  }
  return { files, shapes };
}

/** The origin and site.headers of the skill a shape in <skill>/captures/<task>/ belongs to; undefined without them. */
async function skillSite(path: string): Promise<DraftSite | undefined> {
  const captures = dirname(dirname(path));
  if (basename(captures) !== "captures") return undefined;
  const file = join(dirname(captures), "cli", "src", "site.ts");
  if (!existsSync(file)) return undefined;
  let site: { origin?: unknown; headers?: object } | undefined;
  let notImported: string | undefined;
  try {
    site = ((await import(pathToFileURL(file).href)) as { default?: typeof site }).default;
  } catch (error) {
    notImported = (error as Error).message;
  }
  if (notImported !== undefined) {
    fail(`could not import ${file}: ${notImported} (run bun install in the skill's cli/ first?). draft-contract reads the skill's origin there to tell whether this Operation is on another host of the site's domain (rest.host)`);
  }
  const origin = site?.origin;
  if (typeof origin !== "string" || !/^https?:\/\//.test(origin) || !URL.canParse(origin)) {
    fail(`${file}: origin must be an http(s) URL: draft-contract reads it to tell whether this Operation is on another host of the site's domain (rest.host)`);
  }
  return { origin, headers: Object.fromEntries(Object.entries(site?.headers ?? {}).filter((h): h is [string, string] => typeof h[1] === "string")) };
}

/** A path that is a literal prefix followed only by `:id` segments (never a Next.js data path), with their number. */
function depthOf(path: string): { prefix: string[]; ids: number; slash: boolean } | null {
  if (path.startsWith("/_next/data/")) return null;
  const segments = path.split("/").slice(1);
  const slash = segments.length > 1 && segments.at(-1) === "";
  if (slash) segments.pop();
  const first = segments.indexOf(":id");
  if (first === -1 || segments.slice(first).some((s) => s !== ":id")) return null;
  return { prefix: segments.slice(0, first), ids: segments.length - first, slash };
}

type AtDepth = { file: string; shape: OperationShape };

/**
 * The same method and host at other depths, in the skill's Captures (the drafted shape's own Task included): `members`
 * answer as the drafted shape does and end as it does (with a trailing slash or without), `near` do not. Never captures/explore/ (unless drafted from) nor a failed Capture,
 * nor a page load for a call or a call for a page load (#271). `pageLoadUnder`: for a call, whether a page load sits at any
 * depth under its prefix there, so a folded call is named apart (#271).
 */
function otherDepths(path: string, shape: OperationShape): { members: AtDepth[]; near: AtDepth[]; pageLoadUnder: boolean } {
  const found = { members: [] as AtDepth[], near: [] as AtDepth[], pageLoadUnder: false };
  const taskDir = dirname(path);
  const captures = dirname(taskDir);
  const depth = shape.kind === "rest" ? depthOf(shape.path) : null;
  if (!depth || basename(captures) !== "captures") return found;
  // The members merged so far: what a leaf leaves untold, a member folded before it tells.
  let folded = shape;
  for (const task of readdirSync(captures, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    const dir = join(captures, task);
    // A failed Capture never folds in, the drafted shape's own neither (#317 drafts only its write that went through).
    if (failedCapture(dir) !== undefined || (dir !== taskDir && task === EXPLORE)) continue;
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".shape.json")).sort()) {
      if (join(dir, f) === path) continue;
      const other = parseShape(join(dir, f));
      if (!other || other.kind !== "rest" || other.method !== shape.method || other.host !== shape.host) continue;
      const at = depthOf(other.path);
      if (pageLoad(other) && !pageLoad(shape) && at?.prefix.join("/") === depth.prefix.join("/")) found.pageLoadUnder = true;
      // A page load and a call (#271) are never one Operation, at any depth.
      if (other.path === shape.path || pageLoad(other) !== pageLoad(shape)) continue;
      if (!at || at.ids === depth.ids || at.prefix.join("/") !== depth.prefix.join("/")) continue;
      if (at.slash !== depth.slash) {
        found.near.push({ file: `captures/${task}/${f}`, shape: other });
        continue;
      }
      const theirs = answerSignature(other);
      const ours = answerSignature(folded);
      const alike = ours !== undefined && theirs !== undefined && answersAlike(ours, theirs);
      if (alike) folded = mergeOperation(folded, other);
      (alike ? found.members : found.near).push({ file: `captures/${task}/${f}`, shape: other });
    }
  }
  return found;
}

/**
 * The drafted shape with its other depths merged in as one `:path+` Operation, the comment lines on what was folded
 * and what was not, and each folded depth's Operation name, shallowest first.
 */
function foldDepths(path: string, shape: OperationShape, ownFiles: string[]) {
  const { members, near, pageLoadUnder } = otherDepths(path, shape);
  const notes: string[] = [];
  const root = dirname(dirname(dirname(path)));
  let folded = shape;
  let depths: string[] | undefined;
  if (members.length) {
    const all = [...ownFiles.map((file) => ({ file, shape })), ...members].map((m) => ({ ...m, at: depthOf(m.shape.path)! }));
    all.sort((a, b) => a.at.ids - b.at.ids);
    // A depth that is a call is named apart as the drafted Contract would be (#271), so it never names a page load's.
    const named = [...new Set(all.map((m) => m.at.ids))].map((ids) => {
      const here = all.filter((m) => m.at.ids === ids);
      const call = here.some((m) => isCall(join(root, m.file), m.shape));
      return { here, name: `${here[0]!.shape.operation}${call ? CALL_SUFFIX : ""}` };
    });
    depths = named.map((d) => d.name);
    const list = named.map(({ here, name }) => `${name} (${here.map((m) => m.file).join(", ")})`);
    notes.push(`  // Seen at ${list.length} depths and folded into one Contract with :path+ (reference/contracts.md, the name row): ${list.join(", ")}.`);
    notes.push("  // Name :path+ after what it holds, in name and rest.path alike.");
    for (const m of members) folded = mergeOperation(folded, m.shape);
    const slash = all.every((m) => m.at.slash);
    const foldedPath = `/${[...depthOf(shape.path)!.prefix, ":path+"].join("/")}${slash ? "/" : ""}`;
    folded = { ...folded, path: foldedPath, operation: `${folded.method} ${foldedPath}` };
  }
  if (near.length) {
    notes.push(`  // Also seen at other depths, with a different answer or trailing slash, so not folded in: ${near.map((n) => `${n.shape.method} ${n.shape.path} (${n.file})`).join(", ")}.`);
    // A near depth that would fold when drafted itself becomes a second :path+ Contract of the same name.
    const apart = depths ? near.filter((n) => otherDepths(join(root, n.file), n.shape).members.length) : [];
    if (apart.length) {
      const names = [...new Set(apart.map((n) => n.shape.operation))].join(", ");
      notes.push(`  // Some of those fold too (${names}), into a separate Contract with this same name: give each Contract's :path+ its own name, in name and rest.path.`);
    }
  }
  return { shape: folded, files: members.map((m) => m.file), members, pageLoadUnder: members.length > 0 && pageLoadUnder, notes, depths };
}

/**
 * Whether a REST call has a page load of the same Operation (name and host) in one of the skill's Captures, explore and its
 * own folder included: the call is then named apart (CALL_SUFFIX, #271). A failed Capture other than its own counts for nothing.
 */
function pageLoadBeside(path: string, shape: OperationShape): boolean {
  if (shape.kind !== "rest" || pageLoad(shape)) return false;
  const taskDir = dirname(path);
  const captures = dirname(taskDir);
  const dirs =
    basename(captures) === "captures"
      ? readdirSync(captures, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(captures, d.name))
      : [taskDir];
  return dirs.some(
    (dir) =>
      (dir === taskDir || failedCapture(dir) === undefined) &&
      readdirSync(dir)
        .filter((n) => n.endsWith(".shape.json") && join(dir, n) !== path)
        .some((n) => {
          const other = parseShape(join(dir, n));
          return other !== null && other.kind === "rest" && pageLoad(other) && other.operation === shape.operation && other.host === shape.host;
        }),
  );
}

/** Whether the shape file at `file` is a call named apart (#271): a page load of its Operation beside it, or its -xhr file. */
function isCall(file: string, op: OperationShape): boolean {
  return pageLoadBeside(file, op) || isCallFile(basename(file), op);
}

await runTool(async () => {
  const { values, positionals } = parseFlags(
    process.argv.slice(2),
    {
      name: {
        type: "string",
        help: "GraphQL only: the Contract's name when the Capture has none (an anonymous or persisted query). A REST name stays `METHOD /path` (`METHOD /path (xhr)` for a call to the path of a page load the skill also captured)",
      },
      out: {
        type: "string",
        help: "write the draft to this file (refuses to overwrite) instead of printing it; name a REST file verb + noun (getInvoice.ts)",
      },
    },
    USAGE,
    1,
    ["The one positional argument is a shape file: <skill>/captures/<task>/<operation>.shape.json."],
  );
  if (positionals.length !== 1) fail(`expected one shape file\nusage: ${USAGE}`);
  const path = resolve(positionals[0] as string);
  let shape = readShape(path);
  const failed = failedCapture(dirname(path));
  if (failed && shape.effect === "write" && failed.wrote.includes(shape.operation) && shape.responses.length === 0)
    fail(`this Capture's --script failed (its index.json says scriptFailed) after its write ${shape.operation} went through, and that write was recorded without its answer, so draft-contract cannot draft it: tell the user before you run a new --write Capture, which would send it again`);
  // The write that went through before the script failed drafts all the same: a fresh --write Capture would send it again (#317).
  if (failed && !(shape.effect === "write" && failed.wrote.includes(shape.operation) && shape.responses.length > 0)) {
    const drafted = failed.wrote.filter((w) => !failed.unanswered.includes(w));
    const draft = failed.files.length
      ? `. Its write ${drafted.join(", ")} went through before the script failed, so a fresh --write Capture would send it again: draft that write from this Capture first (${failed.files.join(", ")}), then capture again`
      : "";
    const lost = failed.unanswered.length
      ? `. Its write ${failed.unanswered.join(", ")} went through before the script failed but was recorded without its answer, so draft-contract cannot draft it: tell the user before you run a new --write Capture, which would send it again`
      : "";
    const sent = `${draft}${lost}`;
    fail(`this Capture's --script failed (its index.json says scriptFailed): capture the Task again first${sent}`);
  }
  const warnings = failed
    ? { warnings: [`this Capture's --script failed after its write ${shape.operation} went through (index.json scriptFailed, wrote): drafted from that write's recorded request and answer. Build nothing else on this Capture.`] }
    : {};
  const elsewhere = sameOperationElsewhere(path, shape);
  for (const other of elsewhere.shapes) shape = mergeOperation(shape, other);
  const capture = path.match(/(?:^|[\\/])(captures[\\/].+)$/)?.[1]?.replace(/\\/g, "/");
  const fold = foldDepths(path, shape, [...(capture ? [capture] : []), ...elsewhere.files]);
  // Named apart (#271) when the drafted call, or a depth folded into it, is, or a page load sits at any depth under its
  // prefix: so a folded call never takes a page load's name.
  const root = dirname(dirname(dirname(path)));
  const call = isCall(path, shape) || fold.pageLoadUnder || fold.members.some((m) => isCall(join(root, m.file), m.shape));
  shape = fold.shape;
  const restName = call ? `${contractName(shape)}${CALL_SUFFIX}` : undefined;
  if (values.name !== undefined && shape.kind === "rest") {
    const name = restName ?? contractName(shape);
    fail(
      `--name is for GraphQL only: a REST Operation's name is "${name}" (the Fingerprint, check --op and needs.from use it). ` +
        `Choose the file with --out instead, e.g. --out <skill>/cli/src/operations/${operationFileName(name, draftedEffect(shape))}.ts`,
    );
  }
  const others = [...elsewhere.files, ...fold.files];
  const from = capture && [capture, ...others].join(" + ");
  const { name, source } = draftOperation(shape, { name: values.name ?? restName, from, notes: fold.notes, site: shape.kind === "rest" ? await skillSite(path) : undefined });
  const merged = { ...(others.length ? { mergedFrom: others } : {}), ...(fold.depths ? { depths: fold.depths } : {}) };
  if (values.out) {
    const out = resolve(values.out);
    if (existsSync(out)) fail(`refusing to overwrite ${out}`);
    writeFileSync(out, source);
    return { operation: name, file: out, written: out, ...merged, ...warnings };
  }
  return { operation: name, file: `src/operations/${operationFileName(name, draftedEffect(shape))}.ts`, ...merged, ...warnings, source };
});
