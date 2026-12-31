// The shape every src/commands/<noun>-<verb>.ts exports: one Task as one command.
import type { z } from "zod";
import { Failure } from "./envelope";
import type { Operation } from "./operation";

/** What `call` returns for an Operation: its parsed response, or null too when its Contract declares `notFound`. */
export type CallResult<O extends Operation> = O extends { notFound: object } ? z.output<O["response"]> | null : z.output<O["response"]>;

/**
 * Performs one Operation: validates variables, sends, classifies, returns the parsed response.
 * null: the site answered as the Operation's `notFound` says it does for an item that does not exist.
 */
export type Call = <O extends Operation>(op: O, vars: z.input<O["variables"]>) => Promise<CallResult<O>>;

/** The most items one callEach takes; a command's `--limit` gets `.max(CALL_EACH_MAX)`. */
export const CALL_EACH_MAX = 50;
/** How many of callEach's requests are in flight at once, after the first. */
export const CALL_EACH_CONCURRENCY = 3;

export type Each<O extends Operation> = { vars: z.input<O["variables"]>; result: z.output<O["response"]> };
/** Why callEach stopped part way with a partial result (#293). */
export type PartialReason = "sign-in-wall" | "rate-limit";
export type CallEach = <O extends Operation>(op: O, varsList: z.input<O["variables"]>[]) => Promise<Each<O>[]>;

export type CommandCtx = {
  call: Call;
  /** One read Operation per item, at most CALL_EACH_CONCURRENCY at once; notFound items are skipped; results in input order. */
  callEach: CallEach;
  /** Chain-root ids saved at login (or by bootstrap). */
  session: { readonly ids: Record<string, string> };
  /** The --account value, or the only account when the login has exactly one. */
  account?: string;
  /** Progress line on stderr. */
  note(message: string): void;
};

export type Command<A extends z.ZodObject = z.ZodObject> = {
  /** "<noun> <verb>", in English. */
  name: string;
  summary: string;
  /** Flags (kebab-case on the command line, camelCase keys here). Booleans are presence flags. */
  args: A;
  uses: Operation[];
  /**
   * What the command prints, as a Zod schema written from the Task card (add `.min(1)` or
   * `.positive()` where a value cannot be empty). The result is checked against it before it is
   * printed; a mismatch is Drift (breakType "output"). The result prints as `run` returned it, so
   * the schema may name fewer keys than it has. Nothing that changes the value (transform, pipe, coerce, default, catch, .trim()): it describes the value as printed.
   * Optional so a command written without one still runs; `regen` hints at those.
   */
  output?: z.ZodType;
  run(args: z.output<A>, ctx: CommandCtx): Promise<unknown>;
};

export const defineCommand = <A extends z.ZodObject>(command: Command<A>): Command<A> => command;

/**
 * Ends the command with exit 2 (input): the user's flags are wrong, not the site. Use it when a
 * value the user gave does not exist, e.g. an id that is not in the list Operation's result, or a
 * lookup whose `notFound` answer `call` returned as null, so a
 * typo never reaches the site and never looks like Drift. The message is shown to the agent:
 * name the flag and the command that lists valid values, never echo site data.
 */
export function inputFailure(message: string): never {
  throw new Failure("input", message);
}
