// argv: the global flags, a command's own flags and where `--help` stands.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Command } from "./command";
import { Failure } from "./envelope";
import { flagSpecs, type FlagSpec } from "./help";

/** A usage mistake: exit 2. */
export const input = (message: string) => new Failure("input", message);

/** A path flag as an absolute path: a leading `~` (which the shell leaves alone in `--flag=~/x`) is the home dir. */
export function expandPath(raw: string): string {
  const home = /^~(?=$|[\\/])/.test(raw) ? join(homedir(), raw.slice(1)) : raw;
  return resolve(home);
}

/** Pulls the global flags (--account <id>, --confirm) out of argv, wherever they stand. */
export function splitGlobals(argv: string[]) {
  const rest: string[] = [];
  let account: string | undefined;
  let confirm = false;
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === "--confirm") confirm = true;
    else if (t.startsWith("--confirm=")) throw input("--confirm is a presence flag; pass it without a value");
    else if (t === "--account" || t.startsWith("--account=")) {
      const v = t === "--account" ? argv[++i] : t.slice("--account=".length);
      if (!v || v.startsWith("--")) throw input("--account needs a value");
      if (account !== undefined) throw input("--account given twice");
      account = v;
    } else rest.push(t);
  }
  const words: string[] = [];
  while (words.length < rest.length && !rest[words.length].startsWith("-")) words.push(rest[words.length]);
  return { words, flags: rest.slice(words.length), account, confirm };
}

/** `--name value`, `--name=value`, presence-only booleans, repeatable arrays. Keys come back camelCase. */
export function parseFlags(specs: FlagSpec[], tokens: string[]): Record<string, unknown> {
  const byName = new Map(specs.map((s) => [s.name, s]));
  const out: Record<string, unknown> = {};
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t.startsWith("--")) throw input(`unexpected argument "${t}"`);
    const eq = t.indexOf("=");
    const name = eq < 0 ? t : t.slice(0, eq);
    const spec = byName.get(name);
    if (!spec) throw input(`unknown flag ${name}`);
    if (spec.type === "boolean") {
      if (eq >= 0) throw input(`${name} is a presence flag; pass it without a value`);
      out[spec.key] = true;
      continue;
    }
    const raw = eq >= 0 ? t.slice(eq + 1) : tokens[++i];
    if (raw === undefined || (eq < 0 && raw.startsWith("--"))) throw input(`${name} needs a value`);
    const value = spec.type === "number" && raw.trim() !== "" && !Number.isNaN(Number(raw)) ? Number(raw) : raw;
    if (spec.multiple) out[spec.key] = [...((out[spec.key] as unknown[]) ?? []), value];
    else if (spec.key in out) throw input(`${name} given twice`);
    else out[spec.key] = value;
  }
  return out;
}

/**
 * Whether `--help` or `-h` stands where a flag would: not as the value of a flag that takes one
 * (`--name -h`). Checked before the flags are, so `<command> --bogus --help` still prints help.
 */
export function wantsHelp(specs: FlagSpec[], tokens: string[]): boolean {
  const byName = new Map(specs.map((s) => [s.name, s]));
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "--help" || t === "-h") return true;
    const spec = byName.get(t);
    if (spec && spec.type !== "boolean") i++;
  }
  return false;
}

/** A Task command's flags as its args schema reads them. */
export function parseArgs(command: Command, tokens: string[]) {
  const specs = flagSpecs(command.args);
  const r = command.args.safeParse(parseFlags(specs, tokens));
  if (r.success) return r.data;
  const flagOf = (key: PropertyKey | undefined) => specs.find((s) => s.key === key)?.name ?? String(key ?? "flags");
  throw input(r.error.issues.map((i) => `${flagOf(i.path[0])}: ${i.message}`).join("; "));
}
