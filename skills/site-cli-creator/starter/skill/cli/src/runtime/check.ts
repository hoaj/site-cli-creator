// `check` (SPEC §10): calls every read Operation live in chain order and validates it against
// its Contract. With --writes (or --op <write>) it also drives each write's trigger(page) in
// headless Chrome, intercepts the write request, compares its shape and aborts it. Never writes.
import type { Client } from "./call";
import { ContractError, Failure, type DriftEntry } from "./envelope";
import { operationSegment } from "./fingerprint";
import { isConstantNeed, isPickNeed, isSessionNeed, neverCheckable, neverCheckedWarning } from "./needs";
import { neverProblems, NeverSent } from "./never";
import type { Operation } from "./operation";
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

export async function check(client: Client, operations: Operation[], options: CheckOptions, checkWrites?: WriteChecker): Promise<CheckResult> {
  // A Contract for a request the CLI never sends is a bug in the plugin, whatever --op selects.
  const forbidden = neverProblems(client.site, operations);
  if (forbidden.length) throw new ContractError(`check: site.never forbids Operations in the registry: ${forbidden.join("; ")}`);
  const target = options.op ? findOperation(operations, options.op) : undefined;
  const selected = chainOrder(target ? withChain(operations, target.name) : operations);
  const rows: CheckRow[] = [];
  const warnings: string[] = [];
  const drifts: DriftEntry[] = [];
  const results = new Map<string, unknown>();
  const unavailable = new Set<string>();
  const writes: Operation[] = [];
  let account: Promise<string | undefined> | undefined;
  /** The first network, session or input failure: reported only when nothing drifted. */
  let stopped: Failure | undefined;
  /** The first request site.never refused (a variable built a forbidden path): a bug, reported unless something drifted. */
  let refused: NeverSent | undefined;
  /** A hook (bootstrap, postLogin) made a request site.never refused: no Operation can be reached, nothing is blamed on one. */
  let hookRefused = false;

  for (const op of selected) {
    if (hookRefused) {
      rows.push({ operation: op.name, effect: op.effect, status: "skipped", reason: "never" });
      continue;
    }
    if (halts(stopped)) {
      // Signed out and the sign-in did not complete, or a bot wall: no other Operation can be reached,
      // and a wall is never sent more requests (SPEC §10).
      rows.push({ operation: op.name, effect: op.effect, status: "skipped", reason: stopped!.details.blocked ? "blocked" : "session" });
      continue;
    }
    if (op.effect === "write") {
      if (options.writes || op === target) writes.push(op);
      else rows.push({ operation: op.name, effect: "write", status: "skipped", reason: "run check --writes" });
      continue;
    }
    const skip = (reason: string) => {
      unavailable.add(op.name);
      rows.push({ operation: op.name, effect: "read", status: "skipped", reason });
    };
    try {
      const vars: Record<string, unknown> = {};
      let missing: string | undefined;
      for (const [key, need] of Object.entries(op.needs ?? {})) {
        if (isConstantNeed(need)) {
          vars[key] = need.value;
        } else if (isSessionNeed(need)) {
          if (need.key === "account") vars[key] = await (account ??= client.resolveAccount(options.account));
          else vars[key] = (await client.ensureSession()).ids[need.key];
        } else if (unavailable.has(need.from)) {
          missing = `needs ${need.from}`;
          break;
        } else {
          vars[key] = need.pick(results.get(need.from));
        }
        if (!isConstantNeed(need) && (vars[key] === undefined || vars[key] === null)) {
          missing = `no value for ${key}`;
          break;
        }
      }
      if (missing) {
        skip(missing);
        continue;
      }
      const parsed = op.variables.safeParse(vars);
      if (!parsed.success) {
        const never = neverCheckable(op);
        if (never) {
          skip(`never checkable: ${never.why}`);
          warnings.push(neverCheckedWarning(op.name, never));
        } else skip("needs input the chain does not supply");
        continue;
      }
      results.set(op.name, await client.call(op, vars));
      rows.push({ operation: op.name, effect: "read", status: "ok" });
    } catch (e) {
      if (e instanceof NeverSent) {
        unavailable.add(op.name);
        refused ??= e;
        // Not this Operation's own request (a hook's, a redirect's): the same refusal would end every
        // other Operation, and each would run the hook again.
        hookRefused = e.operation !== op.name;
        rows.push({ operation: op.name, effect: "read", status: hookRefused ? "skipped" : "failed", reason: "never" });
        continue;
      }
      if (!(e instanceof Failure)) throw e;
      unavailable.add(op.name);
      if (e.kind === "drift") drifts.push({ operation: op.name, fingerprint: e.fingerprint ?? "", diff: e.diff ?? [] });
      else {
        // A Drift found earlier must still be reported (SPEC §10), so a network, session or input
        // failure marks this Operation and check goes on; it decides the exit only if nothing drifted.
        stopped ??= e;
        rows.push({ operation: op.name, effect: "read", status: "failed", reason: e.kind });
      }
    }
  }

  const withTrigger = writes.filter((op) => op.trigger);
  for (const op of writes) if (!op.trigger) rows.push({ operation: op.name, effect: "write", status: "skipped", reason: "no trigger" });
  if (withTrigger.length > 0 && !halts(stopped) && !hookRefused) {
    const reads = operations.filter((op) => op.effect === "read");
    const declaredWrites = operations.filter((op) => op.effect === "write");
    try {
      const warn = (m: string) => void warnings.push(m);
      const outcome = await (checkWrites ?? chromeWriteChecker(client.site, client.deps.env, client.fromProfile()))(withTrigger, reads, declaredWrites, warn);
      for (const op of withTrigger) {
        const d = outcome.get(op.name);
        if (d) drifts.push(d);
        else rows.push({ operation: op.name, effect: "write", status: "ok" });
      }
    } catch (e) {
      if (!(e instanceof Failure) || (drifts.length === 0 && !stopped)) throw e;
      stopped ??= e;
      for (const op of withTrigger) rows.push({ operation: op.name, effect: "write", status: "failed", reason: e.kind });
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
