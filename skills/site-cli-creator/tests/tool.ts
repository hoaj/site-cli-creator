// Runs the generator's tools the way an agent does: a child `bun tools/<name>.ts` that prints one JSON document.
import { join } from "node:path";
import { SKILL_ROOT } from "../tools/lib/paths";

export const toolPath = (name: string) => join(SKILL_ROOT, "tools", `${name}.ts`);

export type ToolResult = { code: number; out: any; stderr: string };

/** Runs a tool to its end. Its stdout must be one JSON document, whatever the outcome; `env` is added to this process's. */
export function runTool(tool: string, args: string[], env: Record<string, string> = {}): ToolResult {
  const proc = Bun.spawnSync([process.execPath, tool, ...args], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const stdout = proc.stdout.toString();
  let out: unknown;
  try {
    out = JSON.parse(stdout);
  } catch {
    throw new Error(`not one JSON document on stdout:\n${stdout}\n${proc.stderr.toString()}`);
  }
  return { code: proc.exitCode ?? -1, out, stderr: proc.stderr.toString() };
}

/** The environment without anything a developer's shell may have set for site CLIs. */
export function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("SITE_CLI_") && k !== "STARTER_DIR") env[k] = v;
  return env;
}
