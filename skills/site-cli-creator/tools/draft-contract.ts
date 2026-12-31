#!/usr/bin/env bun
// bun tools/draft-contract.ts <shape.json> [--name <op>] [--out <file.ts>]
// Prints {"operation", "file", "source"}: a draft src/operations/<name>.ts with a
// Zod response schema covering every captured field. The same Operation captured
// for other Tasks of the skill (captures/*/) is merged in, so a field seen as a
// string in one Capture and null in another drafts as nullable. The explore Capture
// (captures/explore/) never is: once fix re-captures a Task, its shapes are old.
// With --out, writes it there (never over an existing file) instead of printing the source.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseFlags } from "./lib/args";
import { CALL_SUFFIX, contractName, draftedEffect, draftOperation, operationFileName } from "./lib/draft";
import { EXPLORE, isCallFile, mergeOperation, pageLoad, type OperationShape } from "./lib/operation-shape";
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

/** What a failed Capture's index.json says (#281, #317): undefined when its --script did not fail; else the write that went through before it failed (`wrote`, by name) and the shape files index.json lists for it. */
function failedCapture(dir: string): { wrote: string[]; files: string[] } | undefined {
  const file = join(dir, "index.json");
  if (!existsSync(file)) return undefined;
  const parsed = parseJson(readFileSync(file, "utf8"));
  const index = parsed.ok ? (parsed.value as any) : undefined;
  if (index?.scriptFailed !== true) return undefined;
  const wrote: string[] = typeof index.wrote === "string" ? index.wrote.split(", ") : [];
  const entries: any[] = Array.isArray(index.operations) ? index.operations : [];
  return { wrote, files: entries.filter((e) => wrote.includes(e?.operation) && e.effect === "write").map((e) => String(e.file)) };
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
  // The write that went through before the script failed drafts all the same: a fresh --write Capture would send it again (#317).
  if (failed && !(shape.effect === "write" && failed.wrote.includes(shape.operation) && shape.responses.length > 0)) {
    const sent = failed.wrote.length
      ? `. Its write ${failed.wrote.join(", ")} went through before the script failed, so a fresh --write Capture would send it again: draft that write from this Capture first${failed.files.length ? ` (${failed.files.join(", ")})` : ""}, then capture again`
      : "";
    fail(`this Capture's --script failed (its index.json says scriptFailed): capture the Task again first${sent}`);
  }
  const warnings = failed
    ? { warnings: [`this Capture's --script failed after its write ${shape.operation} went through (index.json scriptFailed, wrote): drafted from that write's recorded request and answer. Build nothing else on this Capture.`] }
    : {};
  const elsewhere = sameOperationElsewhere(path, shape);
  for (const other of elsewhere.shapes) shape = mergeOperation(shape, other);
  const restName = pageLoadBeside(path, shape) || isCallFile(basename(path), shape) ? `${contractName(shape)}${CALL_SUFFIX}` : undefined;
  if (values.name !== undefined && shape.kind === "rest") {
    const name = restName ?? contractName(shape);
    fail(
      `--name is for GraphQL only: a REST Operation's name is "${name}" (the Fingerprint, check --op and needs.from use it). ` +
        `Choose the file with --out instead, e.g. --out <skill>/cli/src/operations/${operationFileName(name, draftedEffect(shape))}.ts`,
    );
  }
  const capture = path.match(/(?:^|[\\/])(captures[\\/].+)$/)?.[1]?.replace(/\\/g, "/");
  const from = capture && elsewhere.files.length ? [capture, ...elsewhere.files].join(" + ") : capture;
  const { name, source } = draftOperation(shape, { name: values.name ?? restName, from });
  const merged = elsewhere.files.length ? { mergedFrom: elsewhere.files } : {};
  if (values.out) {
    const out = resolve(values.out);
    if (existsSync(out)) fail(`refusing to overwrite ${out}`);
    writeFileSync(out, source);
    return { operation: name, file: out, written: out, ...merged, ...warnings };
  }
  return { operation: name, file: `src/operations/${operationFileName(name, draftedEffect(shape))}.ts`, ...merged, ...warnings, source };
});
