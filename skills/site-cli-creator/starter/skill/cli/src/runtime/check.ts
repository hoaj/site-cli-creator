// `check` (SPEC §10): calls every read Operation live in chain order and validates it against
// its Contract. With --writes (or --op <write>) it also drives each write's trigger(page) in Chrome
// (a window with site.browserWindow), intercepts the write request, compares its shape and aborts
// it. A WebMCP Operation's tool, a write's too, is compared with its Contract on its page first, calling nothing
// (Client.toolDrift). Never writes. Its ids come from `needs`, so an answer a Contract declares notFound is Drift (#273).
import type { Client } from "./call";
import { ContractError, Failure, type DriftEntry } from "./envelope";
import { operationSegment } from "./fingerprint";
import { isConstantNeed, isPickNeed, isSessionNeed, neverCheckable, neverCheckedWarning } from "./needs";
import { neverProblems, NeverSent } from "./never";
import { notFoundProblem, type Operation } from "./operation";
import { chromeWriteChecker, type WriteChecker } from "./write-check";

// The write half, where it lived before 0.27.0: a plugin's own tests may import it from here.
export * from "./write-check";

export type CheckRow = { operation: string; effect: "read" | "write"; status: "ok" | "skipped" | "failed"; reason?: string };
/**
 * `warnings`: read Operations that can never be checked (a required variable nothing in `needs`
 * supplies), and triggers that sent a request site.never forbids (aborted). `ok` is false when
 * `warnings` lists any; the exit stays 0 (no Drift).
 */
export type CheckResult = { ok: boolean; operations: CheckRow[]; warnings?: string[] };
export type CheckOptions = { op?: string; writes?: boolean; account?: string };
/** Operations ordered so every Operation comes after the ones it `needs`; ties keep registry order. */
export function chainOrder(ops: Operation[]): Operation[] {
  const byName = new Map(ops.map((o) => [o.name, o]));
  const deps = (op: Operation) =>
    Object.values(op.needs ?? {}).flatMap((n) => {
      if (!isPickNeed(n)) return [];
      if (!byName.has(n.from)) throw new ContractError(`${op.name} needs ${n.from}, which is not in the registry`);
      return [n.from];
    });
  const out: Operation[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (op: Operation) => {
    const s = state.get(op.name);
    if (s === "done") return;
    if (s === "visiting") throw new ContractError(`needs form a cycle at ${op.name}`);
    state.set(op.name, "visiting");
    for (const d of deps(op)) visit(byName.get(d)!);
    state.set(op.name, "done");
    out.push(op);
  };
  for (const op of ops) visit(op);
  return out;
}

/** The Operation --op names, by its name or (as the Fingerprint writes REST params) its {param} form. */
export function findOperation(ops: Operation[], name: string): Operation {
  const target = ops.find((o) => o.name === name) ?? ops.find((o) => operationSegment(o.name) === name);
  if (!target) throw new Failure("input", `No Operation named "${name}". Operations: ${ops.map((o) => o.name).join(", ")}.`);
  return target;
}

/** The Operation named by --op plus every Operation its chain needs. */
export function withChain(ops: Operation[], name: string): Operation[] {
  const byName = new Map(ops.map((o) => [o.name, o]));
  const target = findOperation(ops, name);
  const keep = new Set<string>();
  const add = (op: Operation) => {
    if (keep.has(op.name)) return;
    keep.add(op.name);
    for (const n of Object.values(op.needs ?? {})) if (isPickNeed(n) && byName.has(n.from)) add(byName.get(n.from)!);
  };
  add(target);
  return ops.filter((o) => keep.has(o.name));
}

/** A failure after which check sends nothing more: signed out for good, or a bot wall (never sent more, SPEC §10). */
const halts = (f: Failure | undefined) => f?.kind === "session" || f?.details.blocked !== undefined;

/**
 * While the site is not answering (the last read that ended failed network), check reads on (a later Drift must still
 * be reported) only while it has run less than this:
 * a read on a site that never answers costs up to 92 s (task.ts's REQUEST_TIMEOUT_MS; 182 s under transport "browser"),
 * so one begun before 60 s ends inside the 300 s the daily drift check gives check, however many reads the skill has (#242).
 */
const NETWORK_GRACE_MS = 60_000;

type Chain = {
  /** What each read Operation answered, and those that gave no answer. */
  results: Map<string, unknown>;
  unavailable: Set<string>;
  account(): Promise<string | undefined>;
};

/** A read Operation's variables from its `needs`, or why the chain cannot supply them. */
async function chainVariables(client: Client, op: Operation, chain: Chain): Promise<{ vars: Record<string, unknown> } | { missing: string }> {
  const vars: Record<string, unknown> = {};
  for (const [key, need] of Object.entries(op.needs ?? {})) {
    if (isConstantNeed(need)) {
      vars[key] = need.value;
      continue;
    }
    if (isSessionNeed(need)) vars[key] = need.key === "account" ? await chain.account() : (await client.ensureSession()).ids[need.key];
    else if (chain.unavailable.has(need.from)) return { missing: `needs ${need.from}` };
    else vars[key] = need.pick(chain.results.get(need.from));
    if (vars[key] === undefined || vars[key] === null) return { missing: `no value for ${key}` };
  }
  return { vars };
}

export async function check(client: Client, operations: Operation[], options: CheckOptions, checkWrites?: WriteChecker): Promise<CheckResult> {
  // A Contract for a request the CLI never sends is a bug in the plugin, whatever --op selects.
  const forbidden = neverProblems(client.site, operations);
  if (forbidden.length) throw new ContractError(`check: site.never forbids Operations in the registry: ${forbidden.join("; ")}`);
  const notFound = operations.map((op) => notFoundProblem(op, client.site)).filter((p): p is string => p !== undefined);
  if (notFound.length) throw new ContractError(`check: ${notFound.join("; ")}`);
  client.notFoundIsDrift = true;
  const target = options.op ? findOperation(operations, options.op) : undefined;
  const selected = chainOrder(target ? withChain(operations, target.name) : operations);
  const rows: CheckRow[] = [];
  const warnings: string[] = [];
  const drifts: DriftEntry[] = [];
  const writes: Operation[] = [];
  let account: Promise<string | undefined> | undefined;
  const chain: Chain = { results: new Map(), unavailable: new Set(), account: () => (account ??= client.resolveAccount(options.account)) };
  const row = (op: Operation, status: CheckRow["status"], reason?: string) => void rows.push({ operation: op.name, effect: op.effect, status, ...(reason !== undefined && { reason }) });
  /** The first network, session or input failure: reported only when nothing drifted. */
  let stopped: Failure | undefined;
  /** The first request site.never refused (a variable built a forbidden path): a bug, reported unless something drifted. */
  let refused: NeverSent | undefined;
  /** A hook (bootstrap, postLogin) made a request site.never refused: no Operation can be reached, nothing is blamed on one. */
  let hookRefused = false;
  /** The last read that ended failed network: the site is not answering now. Any answer from it clears this. */
  let notAnswering = false;
  const started = Date.now();

  for (const op of selected) {
    if (hookRefused) {
      row(op, "skipped", "never");
      continue;
    }
    if (halts(stopped)) {
      // Signed out and the sign-in did not complete, or a bot wall: no other Operation can be reached,
      // and a wall is never sent more requests (SPEC §10).
      row(op, "skipped", stopped!.details.blocked ? "blocked" : "session");
      continue;
    }
    if (op.effect === "write" && !op.webmcp) {
      if (options.writes || op === target) writes.push(op);
      else row(op, "skipped", "run check --writes");
      continue;
    }
    const skip = (reason: string) => {
      chain.unavailable.add(op.name);
      row(op, "skipped", reason);
    };
    if (notAnswering && Date.now() - started >= NETWORK_GRACE_MS) {
      skip("network"); // the site is not answering, and time is running out
      continue;
    }
    try {
      if (op.webmcp) {
        // Its tool on its page, compared with the Contract: listing the page's tools sends nothing, so a write's too.
        const drift = await client.toolDrift(op);
        if (drift) throw drift;
        if (op.effect === "write") {
          row(op, "ok");
          continue;
        }
      }
      const chained = await chainVariables(client, op, chain);
      if ("missing" in chained) {
        skip(chained.missing);
        continue;
      }
      const { vars } = chained;
      const parsed = op.variables.safeParse(vars);
      if (!parsed.success) {
        const never = neverCheckable(op);
        if (never) {
          skip(`never checkable: ${never.why}`);
          warnings.push(neverCheckedWarning(op.name, never));
        } else skip("needs input the chain does not supply");
        continue;
      }
      chain.results.set(op.name, await client.call(op, vars));
      notAnswering = false;
      row(op, "ok");
    } catch (e) {
      if (e instanceof NeverSent) {
        chain.unavailable.add(op.name);
        refused ??= e;
        // Not this Operation's own request (a hook's, a redirect's): the same refusal would end every
        // other Operation, and each would run the hook again.
        hookRefused = e.operation !== op.name;
        row(op, hookRefused ? "skipped" : "failed", "never");
        continue;
      }
      if (!(e instanceof Failure)) throw e;
      chain.unavailable.add(op.name);
      notAnswering = e.kind === "network";
      if (e.kind === "drift") drifts.push({ operation: op.name, fingerprint: e.fingerprint ?? "", diff: e.diff ?? [] });
      else {
        // A Drift found earlier must still be reported (SPEC §10), so a network, session or input
        // failure marks this Operation and check goes on; it decides the exit only if nothing drifted.
        stopped ??= e;
        row(op, "failed", e.kind);
      }
    }
  }

  const withTrigger = writes.filter((op) => op.trigger);
  for (const op of writes) if (!op.trigger) row(op, "skipped", "no trigger");
  if (withTrigger.length > 0 && !halts(stopped) && !hookRefused) {
    const reads = operations.filter((op) => op.effect === "read");
    const declaredWrites = operations.filter((op) => op.effect === "write");
    try {
      const warn = (m: string) => void warnings.push(m);
      const outcome = await (checkWrites ?? chromeWriteChecker(client.site, client.deps.env, client.fromProfile()))(withTrigger, reads, declaredWrites, warn);
      for (const op of withTrigger) {
        const d = outcome.get(op.name);
        if (d) drifts.push(d);
        else row(op, "ok");
      }
    } catch (e) {
      if (!(e instanceof Failure) || (drifts.length === 0 && !stopped)) throw e;
      stopped ??= e;
      for (const op of withTrigger) row(op, "failed", e.kind);
    }
  }

  if (drifts.length > 0) {
    const others = rows.filter((r) => r.status === "failed");
    const also = others.length ? ` ${others.length} other Operation(s) could not be checked (${[...new Set(others.map((r) => r.reason))].join(", ")}).` : "";
    throw new Failure("drift", `check: ${drifts.length} Operation(s) drifted: ${drifts.map((d) => d.operation).join(", ")}.${also}`, { drifts });
  }
  if (refused) throw refused;
  if (stopped) throw stopped;
  return { ok: warnings.length === 0, operations: rows, ...(warnings.length ? { warnings } : {}) };
}
