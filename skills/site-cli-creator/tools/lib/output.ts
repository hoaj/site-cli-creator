// Every tool prints exactly one JSON document on stdout. Failures print
// {"error": {"message"}} and exit 1; progress goes to stderr.
import { writeStdout } from "../../starter/skill/cli/src/runtime/envelope";

/** An expected failure whose message is safe and useful to show as-is. */
export class ToolError extends Error {
  override name = "ToolError";
  constructor(
    message: string,
    /** Extra fields for the error JSON, such as the unmet requirements. */
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** --help: not a failure. runTool prints the value and exits 0. */
export class ToolHelp {
  constructor(readonly value: unknown) {}
}

export function fail(message: string, details?: Record<string, unknown>): never {
  throw new ToolError(message, details);
}

export function progress(message: string): void {
  process.stderr.write(`${message}\n`);
}

/** The first line of an error message or a command's stderr (leading blank lines skipped), for one-line notes. */
export const firstLine = (text: string): string => text.trim().split("\n")[0] ?? "";

/** A reader that closed the pipe does not change how the tool ends. */
const printJson = (value: unknown): Promise<void> => writeStdout(`${JSON.stringify(value, null, 2)}\n`).catch(() => {});

/** Runs a tool's main function and turns its result or failure into the JSON contract. */
export async function runTool(main: () => Promise<unknown>): Promise<never> {
  let result: unknown;
  let code = 0;
  try {
    result = await main();
  } catch (error) {
    if (error instanceof ToolHelp) result = error.value;
    else {
      const message = error instanceof Error ? error.message : String(error);
      if (!(error instanceof ToolError) && error instanceof Error && error.stack) {
        process.stderr.write(`${error.stack}\n`);
      }
      result = { error: { message, ...(error instanceof ToolError ? error.details : {}) } };
      code = 1;
    }
  }
  await printJson(result);
  process.exit(code);
}
