// `help` as JSON. tools/regen.ts builds the SKILL.md command table from this output.
import type { z } from "zod";
import type { Command } from "./command";
import { EXIT, nextStep, type Kind } from "./envelope";
import { neverList } from "./never";
import { outputShape } from "./output";
import { unwrap } from "./zod-schema";
import type { Site } from "./site";

export type FlagType = "boolean" | "string" | "number" | "enum";
export type FlagSpec = {
  /** As typed on the command line, kebab-case: "--from-date". */
  name: string;
  /** The key in the command's args schema: "fromDate". */
  key: string;
  type: FlagType;
  /** Repeat the flag to pass several values. */
  multiple: boolean;
  required: boolean;
  values?: string[];
  description?: string;
};

export const kebab = (key: string) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

export function flagSpecs(args: z.ZodObject): FlagSpec[] {
  return Object.entries(args.shape).map(([key, field]) => {
    const schema = field as z.ZodType;
    let inner: any = unwrap(schema);
    const multiple = inner._zod.def.type === "array";
    if (multiple) inner = unwrap(inner._zod.def.element);
    const t = inner._zod.def.type;
    const type: FlagType = t === "boolean" ? "boolean" : t === "number" || t === "int" || t === "bigint" ? "number" : t === "enum" ? "enum" : "string";
    // Zod 4 marks `.optional()` as optin "optional" and `.default()` as "defaulted": either may be left out.
    const optin = (schema as any)._zod.optin;
    const spec: FlagSpec = { name: `--${kebab(key)}`, key, type, multiple, required: optin !== "optional" && optin !== "defaulted" && type !== "boolean" };
    if (type === "enum") spec.values = Object.values(inner._zod.def.entries).map(String);
    const description = schema.description ?? inner.description;
    if (description) spec.description = description;
    return spec;
  });
}

export const isWriteCommand = (c: Command) => c.uses.some((op) => op.effect === "write");

const flag = (name: string, type: FlagType, description: string): FlagSpec => ({ name: `--${name}`, key: name, type, multiple: false, required: false, description });

export const GLOBAL_FLAGS: FlagSpec[] = [
  flag("account", "string", "which account to act for, when the login has several"),
  flag("confirm", "boolean", "send write Operations; without it a write command prints a dry run"),
];

/** The built-in commands, in the order help lists them. One with no summary is hidden; run() in main.ts runs each. */
export const BUILTINS = {
  help: { summary: "Commands, flags and exit codes as JSON", flags: [] },
  login: {
    summary: "Open Chrome so the user signs in; run it when a command fails with kind session",
    flags: [flag("from-profile", "string", "reuse the sign-in another Chrome profile holds (the Capture tool's ~/.site-cli-creator/profile) instead of signing in again")],
  },
  check: {
    summary: "Call every read Operation live and validate it against its Contract; --writes also checks writes without sending them",
    flags: [flag("op", "string", "check one Operation and the chain it needs"), flag("writes", "boolean", "also check write Operations in headless Chrome (aborted, never sent)")],
  },
  doctor: { summary: "Versions, state dir, Chrome, gh status and binary findings, for reports", flags: [] },
  version: { summary: "Print the version", flags: [] },
  mcp: {
    summary: "Serve the Task commands as MCP tools: over stdio for MCP clients such as Claude Desktop or Cursor (started by the client), or with --http as a remote server behind the Owner's sign-in; not for agents",
    flags: [
      flag("http", "boolean", "remote mode: serve over HTTP behind the Owner's sign-in, for web and phone clients. Needs OWNER_PASSWORD (12+ characters) or OWNER_PASSWORD_HASH, and PUBLIC_URL (https; http only on localhost). The Owner gives the server a Session on its Setup page, <PUBLIC_URL>/setup. Without it, local mode over stdio"),
      flag("port", "number", "the HTTP port in remote mode (default: PORT, else 8080)"),
      flag("hash-password", "boolean", "read the Owner password on stdin and print the OWNER_PASSWORD_HASH to set on the host instead of OWNER_PASSWORD"),
    ],
  },
  // The platform smoke test in the generator's CI (SPEC §9).
  selftest: { flags: [flag("url", "string", "an http(s) URL to fetch"), flag("no-chrome", "boolean", "only the fetch, no Chrome")] },
} satisfies Record<string, { summary?: string; flags: FlagSpec[] }>;

export type Builtin = keyof typeof BUILTINS;

export const isBuiltin = (name: string): name is Builtin => Object.hasOwn(BUILTINS, name);

/** A flag's description, for the MCP tool schemas that take the same argument. */
export const flagDescription = (flags: FlagSpec[], key: string) => flags.find((f) => f.key === key)!.description!;

/**
 * `<command> --help`: that command's entry from help() (a Task command or a listed built-in) with
 * its usage line and the global flags. Undefined when help() lists no command of that name.
 */
export function commandHelp(site: Site, commands: Command[], name: string) {
  const h = help(site, commands);
  const entry = [...h.commands, ...h.builtins].find((c) => c.name === name);
  return entry && { ...entry, usage: `${site.skill} ${name} [flags]`, globalFlags: h.globalFlags };
}

/** A command's output shape for help; a schema outputShape cannot read is "any", never a failure of help. */
function shapeOf(schema: unknown): string {
  try {
    return outputShape(schema);
  } catch {
    return "any";
  }
}

export function help(site: Site, commands: Command[]) {
  const never = neverList(site);
  const builtins = Object.entries(BUILTINS as Record<Builtin, { summary?: string; flags: FlagSpec[] }>)
    .filter(([name, b]) => b.summary !== undefined && (name !== "login" || site.auth === "login"))
    .map(([name, b]) => ({ name, summary: b.summary, flags: b.flags }));
  return {
    plugin: site.plugin,
    skill: site.skill,
    version: site.version,
    auth: site.auth,
    usage: `${site.skill} <command> [flags]`,
    commands: commands.map((c) => ({ name: c.name, summary: c.summary, write: isWriteCommand(c), flags: flagSpecs(c.args), ...(c.output && { output: shapeOf(c.output) }) })),
    builtins,
    globalFlags: GLOBAL_FLAGS,
    // site.never: what the CLI never does, whatever the flags; the user does it on the site.
    ...(never.length > 0 && { never }),
    exitCodes: (Object.entries(EXIT) as [keyof typeof EXIT, number][]).map(([kind, code]) => ({
      code,
      kind,
      ...(kind !== "ok" && { next: nextStep(kind as Kind, site) }),
    })),
  };
}
