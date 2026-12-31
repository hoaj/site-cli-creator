// bun scripts/drift-check.ts [--root .] [--repo <owner/name>] [--run-url <url>] [--walls <file>] [--dry-run]
//
// The daily drift check (.github/workflows/drift-check.yml, site-cli-creator's SPEC §10). For every CLI skill in
// skills/*: install the released binary with the skill's own install.sh, run its read-only
// `check` (never --writes: the check must not touch anyone's account), and open an issue the
// maintainer can act on:
//
//   exit 3 (drift)    one issue per Fingerprint, titled with the Fingerprint exactly, label drift:
//                     the same title the Feedback skill writes, so a user's report and the daily
//                     check never file the same Drift twice (and, like it, a closed one counts
//                     while its fix is not released yet); on a skill with no sign-in, a check whose every
//                     Drift is a bare HTTP 403 (an `auth` Fingerprint ending in 403) is held back like Imunify360
//                     below (kind http-403, summary only) while --walls reads a file from earlier runs, then filed as
//                     that Drift with a note that it may be the runner's address; without such a file, as Drift at once
//   exit 1/2 (error)  "check: <plugin>:<skill>: the daily check failed (<kind>)", label bug
//   exit 4 (session)  "ci-session: <plugin>:<skill>: …", label ci-session: the CI session expired
//   exit 5 (network)  reported in the run's summary only; a rate limit (blocked "rate-limit") always; a sign-in wall (blocked "sign-in-wall") too, until it
//                     has been seen on every run for a day (--walls keeps since when; --dry-run leaves it as it was): then
//                     "check: <plugin>:<skill>: the daily check failed (sign-in-wall)", label bug; so is Imunify360
//                     (blocked "imunify360"), which refuses some runners' addresses only, after three days, filed as (blocked)
//
// A skill whose site.ts says `dailyCheck: false` (the maintainer's answer when add-skill asked) is left out.
// A login skill is checked only when the secret SESSION_<PLUGIN>_<SKILL> holds its session.json
// (raw JSON or base64); the workflow passes it by name, with ACCOUNT_<PLUGIN>_<SKILL>. Without it the skill is
// skipped with a notice, and one the workflow does not pass is an error. The check's output carries shapes and type names only, never site values,
// and this script prints none of it beyond the Fingerprints and type-only diffs the issues hold.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { flag } from "./run";
import { compareVersions } from "./versions";

export type Result = "ok" | "drift" | "error" | "session" | "no-session" | "network" | "install" | "off";
/** `dailyCheck`: site.ts's answer to add-skill's question; false keeps the skill out of the daily check. */
export type Skill = { plugin: string; skill: string; dir: string; version: string; auth: "login" | "none"; dailyCheck: boolean };
export type Drift = { operation: string; fingerprint: string; diff: unknown[] };
/** `unfiled`: Drift entries with no Fingerprint to file under (they turn the run red). `drifts` of a network outcome of kind http-403: the bare 403s it holds back (bare403). */
export type Outcome = { result: Result; detail: string; drifts: Drift[]; kind?: string; unfiled?: number };
export type Issue = { number: number; title: string; state: "OPEN" | "CLOSED"; closedAt?: string; labels?: { name: string }[] };
/** `isolated`: the child sees none of this job's secrets (SESSION_*, ACCOUNT_*, GH_TOKEN, GITHUB_TOKEN, and SECRETS_JSON, which older workflows set). */
export type Exec = (cmd: string[], opts?: { cwd?: string; env?: Record<string, string>; stdin?: string; timeoutMs?: number; isolated?: boolean }) => { code: number; stdout: string; stderr: string };

/** Every CLI skill of the plugin: a skills/<skill>/ folder with install.sh and cli/src/site.ts (not the Feedback or Deploy skill). */
export function discover(root: string): Skill[] {
  const out: Skill[] = [];
  const skillsDir = join(root, "skills");
  if (!existsSync(skillsDir)) return out;
  for (const skill of readdirSync(skillsDir).sort()) {
    const dir = join(skillsDir, skill);
    const site = join(dir, "cli", "src", "site.ts");
    if (!existsSync(join(dir, "install.sh")) || !existsSync(site)) continue;
    const src = readFileSync(site, "utf8");
    const field = (name: string) => new RegExp(`^\\s*${name}:\\s*"([^"]+)"`, "m").exec(src)?.[1];
    out.push({
      plugin: field("plugin") ?? "__PLUGIN__",
      skill: field("skill") ?? skill,
      dir,
      version: field("version") ?? "unknown",
      auth: field("auth") === "login" ? "login" : "none",
      // Absent (a skill made before the question existed) is on.
      dailyCheck: !/^\s*dailyCheck:\s*false\b/m.test(src),
    });
  }
  return out;
}

/** The secret that holds a login skill's CI session: SESSION_<PLUGIN>_<SKILL>, upper case. */
export function secretName(s: Pick<Skill, "plugin" | "skill">): string {
  return `SESSION_${s.plugin}_${s.skill}`.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
}

/** The secret that names the account a CI login with several accounts is checked for: ACCOUNT_<PLUGIN>_<SKILL>. */
export function accountName(s: Pick<Skill, "plugin" | "skill">): string {
  return secretName(s).replace(/^SESSION_/, "ACCOUNT_");
}

/** The line that passes a secret to the check step, under its own name. */
export const secretLine = (name: string) => `${name}: \${{ secrets.${name} }}`;

/** session.json text from a secret holding the raw JSON or its base64. Null when it is neither. */
export function sessionText(secret: string | undefined): string | null {
  if (!secret || !secret.trim()) return null;
  const raw = secret.trim();
  if (raw.startsWith("{")) return raw;
  try {
    const decoded = Buffer.from(raw, "base64").toString("utf8").trim();
    return decoded.startsWith("{") ? decoded : null;
  } catch {
    return null;
  }
}

/** The exit code realExec reports for a child its time limit killed. */
export const TIMED_OUT = 124;
/** The exit code realExec reports for a child a signal killed (a segfault, the OOM killer): a crash. */
export const KILLED = 125;

/** What one `check` run means, from its exit code and its stdout (one JSON document). */
export function classify(code: number, stdout: string): Outcome {
  let doc: any = null;
  try {
    doc = JSON.parse(stdout);
  } catch {
    // a crash before the envelope: handled as an error below
  }
  const err = doc?.error;
  if (code === 0 && doc && !err) {
    const ops = Array.isArray(doc.operations) ? doc.operations : [];
    const ok = ops.filter((o: { status?: string }) => o.status === "ok").length;
    const warnings = Array.isArray(doc.warnings) ? doc.warnings.length : 0;
    return { result: "ok", detail: `${ok} Operation(s) ok${warnings ? `, ${warnings} not checkable` : ""}`, drifts: [] };
  }
  // Killed by its time limit (realExec's 124): the site hung, which is the site not answering.
  // Killed at its time limit: a hang (a deadlocked renew, a Chrome window that never opens), filed once.
  if (code === TIMED_OUT && !err) return { result: "error", detail: "check timed out", drifts: [], kind: "timeout" };
  if (code === KILLED && !err) return { result: "error", detail: "check was killed by a signal", drifts: [], kind: "crash" };
  // A rate limit (a 429 past the CLI's wait or retries) passes with time: a day the site did not answer, never filed.
  if (err?.blocked === "rate-limit") return { result: "network", detail: "the site limited the runner's requests (HTTP 429)", drifts: [], kind: "rate-limit" };
  // A signed-out site's sign-in wall (site.signInWall) comes and goes with how much the runner's address has asked:
  // a day the site did not answer, which a later day's check makes up for, unless it lasts (lastingWall).
  if (err?.blocked === "sign-in-wall") return { result: "network", detail: "the site showed the runner its sign-in page", drifts: [], kind: "sign-in-wall" };
  // Imunify360 refuses some of the runners' addresses and lets the next one through: like a sign-in wall.
  if (err?.blocked === "imunify360") return { result: "network", detail: "the site's Imunify360 refuses the runner's address", drifts: [], kind: "imunify360" };
  // The site refuses the runner (a bot wall, a blocked datacenter address): every day the same, so it is filed once.
  if (err?.blocked) return { result: "error", detail: "the site blocks the runner", drifts: [], kind: "blocked" };
  const kind: string = err?.kind ?? (code === 3 ? "drift" : code === 4 ? "session" : code === 5 ? "network" : "bug");
  if (kind === "drift") {
    const all: Drift[] = Array.isArray(err?.drifts) ? err.drifts : [];
    const drifts = all.filter((d) => d?.fingerprint);
    if (drifts.length === 0 && err?.fingerprint) drifts.push({ operation: "", fingerprint: err.fingerprint, diff: err.diff ?? [] });
    // Drift with no Fingerprint to file under: an error the maintainer must see, never a silent pass.
    if (drifts.length === 0) return { result: "error", detail: `check reported drift with no Fingerprint (exit ${code})`, drifts: [], kind };
    const unfiled = all.length - all.filter((d) => d?.fingerprint).length;
    const more = unfiled > 0 ? `, and ${unfiled} with no Fingerprint` : "";
    return { result: "drift", detail: `${drifts.length} Operation(s) drifted: ${drifts.map((d) => d.operation || d.fingerprint).join(", ")}${more}`, drifts, kind, ...(unfiled > 0 ? { unfiled } : {}) };
  }
  if (kind === "session") return { result: "session", detail: "the CI session is signed out or expired", drifts: [], kind };
  if (kind === "network") return { result: "network", detail: "the site did not answer", drifts: [], kind };
  return { result: "error", detail: `check failed (${kind}, exit ${code})`, drifts: [], kind };
}

/** How long a sign-in wall must have been seen, on every run, before it is filed: a day, less the schedule's delays. */
export const WALL_LASTS_MS = 20 * 3600 * 1000;
/** The same for Imunify360 and a bare 403 (bare403), by the runner's address: three days, since a daily run may well draw a refused one twice in a row. */
export const ADDRESS_WALL_LASTS_MS = 68 * 3600 * 1000;

/** The end of a bare 403's Fingerprint: an `auth` Drift answered HTTP 403, not 401, a redirect or GraphQL's UNAUTHENTICATED. */
const BARE_403 = ":auth::403";

/**
 * On a skill with no sign-in, a check whose every Drift is a bare 403: the CLI reports it as Drift (SPEC §10), but from a
 * runner it is as often a block of the runner's address, which a home connection passes (#299). A day the site did not
 * answer, kind `http-403`, keeping its Drift entries, which lastingWall files as Drift once they have lasted. A check with any other Drift, or an
 * entry with no Fingerprint, stays Drift, its 403s with it.
 */
function bare403(s: Skill, o: Outcome): Outcome {
  if (s.auth !== "none" || o.result !== "drift" || o.unfiled || !o.drifts.every((d) => d.fingerprint.endsWith(BARE_403))) return o;
  const ops = o.drifts.map((d) => d.operation || d.fingerprint).join(", ");
  return { result: "network", detail: `the site answered a bare HTTP 403 to ${ops}: on a site with no sign-in, maybe a block of the runner's address`, drifts: o.drifts, kind: "http-403" };
}

/**
 * A sign-in wall seen on every run for WALL_LASTS_MS is no busy address but a site that now wants a sign-in for the
 * content (SPEC §10): an error, filed once. So is Imunify360 on every run for ADDRESS_WALL_LASTS_MS: it refuses more
 * than the odd address; and so is a bare 403 on a skill with no sign-in (bare403, which runs first), the same way, but
 * filed as its Drift (kind `http-403`, which planIssues gives a note that it may be the runner's address).
 * `held` is false when the run read no walls file (no --walls, a local run, a cache GitHub evicted, a file that does not
 * parse): no row can be told, so a bare 403 stays Drift at once (#299).
 * `walls` holds, per `<plugin>:<skill>` (Imunify360's with `:imunify360` after it, a bare 403's with `:http-403`), when
 * the wall was first seen in an unbroken row of walled runs (drift-check.yml keeps the file between runs); any other outcome ends the row.
 */
export function lastingWall(s: Skill, o: Outcome, walls: Record<string, string>, now = Date.now(), held = true): Outcome {
  if (held) o = bare403(s, o);
  const signIn = `${s.plugin}:${s.skill}`;
  const address = `${signIn}:imunify360`;
  const forbidden = `${signIn}:http-403`;
  if (o.kind !== "sign-in-wall") delete walls[signIn];
  if (o.kind !== "imunify360") delete walls[address];
  if (o.kind !== "http-403") delete walls[forbidden];
  if (o.kind !== "sign-in-wall" && o.kind !== "imunify360" && o.kind !== "http-403") return o;
  const byAddress = o.kind !== "sign-in-wall";
  const key = o.kind === "imunify360" ? address : o.kind === "http-403" ? forbidden : signIn;
  walls[key] ??= new Date(now).toISOString();
  if (now - Date.parse(walls[key]) < (byAddress ? ADDRESS_WALL_LASTS_MS : WALL_LASTS_MS)) return o;
  if (o.kind === "http-403") {
    const ops = o.drifts.map((d) => d.operation || d.fingerprint).join(", ");
    return { result: "drift", detail: `the site has answered a bare HTTP 403 to ${ops} on every run since ${walls[key]}`, drifts: o.drifts, kind: "http-403" };
  }
  if (o.kind === "imunify360") return { result: "error", detail: `the site's Imunify360 has refused the runner on every run since ${walls[key]}`, drifts: [], kind: "blocked" };
  return { result: "error", detail: `the site has shown the runner its sign-in page on every run since ${walls[key]}`, drifts: [], kind: "sign-in-wall" };
}

export const errorTitle = (s: Skill, kind: string) => `check: ${s.plugin}:${s.skill}: the daily check failed (${kind})`;
export const sessionTitle = (s: Skill) => `ci-session: ${s.plugin}:${s.skill}: the daily check needs a new session`;

export type IssuePlan = { title: string; labels: string[]; body: string; existing?: number };

/** The version in a `fixed-in:vX.Y.Z` label, else null. */
export function fixedIn(issue: Issue): string | null {
  for (const { name } of issue.labels ?? []) {
    const m = /^fixed-in:v(\d+\.\d+\.\d+)$/.exec(name);
    if (m) return m[1]!;
  }
  return null;
}

/** How long a closed check: or ci-session: issue still stands for what it reported: a deliberate close is final. */
export const RECENT_MS = 14 * 24 * 3600 * 1000;

/**
 * How long a Drift issue closed without a fixed-in label still stands for it: a release follows a fix's merge
 * within minutes, so one closed longer ago was closed without a fix (by hand, as a blip) and its Drift is live.
 */
export const DRIFT_CLOSED_MS = 24 * 3600 * 1000;

function closedWithin(i: Issue, ms: number, now: number): boolean {
  const at = Date.parse(i.closedAt ?? "");
  return Number.isNaN(at) || now - at < ms;
}

/** The closed issue closed last (by `closedAt`, else the highest number). */
function lastClosed(closed: Issue[]): Issue | undefined {
  const at = (i: Issue) => Date.parse(i.closedAt ?? "") || 0;
  return [...closed].sort((a, b) => at(b) - at(a) || b.number - a.number)[0];
}

/**
 * The closed issue that already stands for this Drift, decided as the Feedback skill decides it: by the most
 * recently closed match, against the highest fixed-in label among all of them. It stands when that issue has no
 * fixed-in label and was closed in the last DRIFT_CLOSED_MS (its fix is merged, not released yet; one closed longer
 * ago was closed without a fix, so the Drift is live again), or the highest fix shipped in a version newer than the
 * one checked. Null when the fix shipped at or below that version: the Drift came back.
 */
export function pendingFix(closed: Issue[], s: Skill, now = Date.now()): Issue | null {
  const last = lastClosed(closed);
  if (!last) return null;
  if (fixedIn(last) === null) return closedWithin(last, DRIFT_CLOSED_MS, now) ? last : null;
  const highest = closed.map(fixedIn).filter((v): v is string => v !== null).sort(compareVersions).at(-1)!;
  return s.version !== "unknown" && compareVersions(highest, s.version) > 0 ? last : null;
}

/**
 * The issues an outcome calls for. `existing` is set when an issue already stands for it: an open
 * one with that exact title, or (Drift) a closed one whose fix is not released at this version yet.
 */
export function planIssues(s: Skill, o: Outcome, open: Issue[], runUrl: string | undefined, closed: Issue[], repo: string, now = Date.now()): IssuePlan[] {
  // Of several open matches, the oldest, as the Feedback skill picks.
  const exact = (title: string) => open.filter((i) => i.title === title && i.state === "OPEN").sort((a, b) => a.number - b.number)[0]?.number;
  // A check: or ci-session: issue closed in the last RECENT_MS still stands for it (closed as expected, or being
  // handled): not filed again each morning.
  const standing = (title: string) => exact(title) ?? lastClosed(closed.filter((i) => i.title === title && closedWithin(i, RECENT_MS, now)))?.number;
  const run = runUrl ? `\n\nRun: ${runUrl}` : "";
  if (o.result === "drift") {
    return o.drifts.map((d) => {
      const same = closed.filter((i) => i.title === d.fingerprint);
      const back = lastClosed(same);
      return {
        title: d.fingerprint,
        labels: ["drift"],
        existing: exact(d.fingerprint) ?? pendingFix(same, s, now)?.number,
        body: [
          `The daily check found Drift in \`${s.plugin}\` ${s.version}, skill \`${s.skill}\`${d.operation ? `, Operation \`${d.operation}\`` : ""}: the site changed away from the Contract.`,
          "",
          "Type-only diff (no site values):",
          "",
          "```json",
          JSON.stringify(d.diff ?? [], null, 2),
          "```",
          back ? `\nThis Drift was reported before in #${back.number}${fixedIn(back) === null ? ", closed without a released fix," : ""} and has come back.` : "",
          o.kind === "http-403" ? `\n${o.detail[0]!.toUpperCase()}${o.detail.slice(1)}, with no bot protection's page: on a site with no sign-in that is as often the runner's address being refused, which a home connection passes, as a change on the site. Run it locally first (\`skills/${s.skill}/bin/${s.skill} check\`): when it fails there too, it is this Drift (an empty 403 often wants the headers that name the frontend app). When it passes there, it is the runner's address, which no Contract change fixes: a proxy in the \`SITE_CLI_PROXY\` repository secret, which drift-check.yml passes to the check, or \`transport: "browser"\` in \`skills/${s.skill}/cli/src/site.ts\` if Chrome gets through; else set \`dailyCheck: false\` there to leave the skill out.` : "",
          "",
          "Fix it with site-cli-creator's `fix` mode. Filed by the daily drift check." + run,
        ].join("\n"),
      };
    });
  }
  if (o.result === "error") {
    const title = errorTitle(s, o.kind ?? "bug");
    const blocked = o.kind === "blocked"
      ? ` The site refuses requests from the CI runner (a bot wall or a blocked address), which no Contract change fixes: try \`transport: "browser"\` in \`skills/${s.skill}/cli/src/site.ts\` if Chrome gets through; when it is the runner's address, a proxy in the \`SITE_CLI_PROXY\` repository secret, which drift-check.yml passes to the check; else set \`dailyCheck: false\` there to leave the skill out.`
      : o.kind === "sign-in-wall"
        ? ` ${o.detail[0]!.toUpperCase()}${o.detail.slice(1)} (\`site.signInWall\`): a wall for a busy address would have let a run through by now, so the site may now want a sign-in for that content. Handle it as a \`blocked:sign-in-wall\` issue in site-cli-creator's \`fix\` mode.`
        : "";
    // Its check would pass locally: only the CI session is wrong, and `detail` says how (names, never a value).
    const what = o.kind === "secret"
      ? `The daily check of \`${s.plugin}\` ${s.version}, skill \`${s.skill}\`, has no session to run with: ${o.detail} (README: Daily drift check).`
      : `The daily \`check\` of \`${s.plugin}\` ${s.version}, skill \`${s.skill}\`, failed with kind \`${o.kind}\` instead of passing or reporting Drift.${blocked} Run it locally (\`skills/${s.skill}/bin/${s.skill} check\`) to see the envelope.`;
    return [{
      title,
      labels: ["bug"],
      existing: standing(title),
      body: `${what} Filed by the daily drift check.${run}`,
    }];
  }
  if (o.result === "session") {
    const title = sessionTitle(s);
    return [{
      title,
      labels: ["ci-session"],
      existing: standing(title),
      body: [
        `The daily check of \`${s.plugin}\`, skill \`${s.skill}\`, could not sign in: its CI session expired or was signed out. Until it is renewed, the skill is not checked.`,
        "",
        "To renew it, at the repo root on the maintainer's machine, sign in in a throwaway state dir (a copy of your own session.json would share its refresh token with your machine, and whichever renews first spends the other's; the parentheses keep SITE_CLI_HOME out of your shell, and your own sign-in as it is):",
        "",
        "```sh",
        `(cd skills/${s.skill} && export SITE_CLI_HOME="$(mktemp -d)" && bin/${s.skill} login && gh secret set ${secretName(s)} --repo ${repo} < "$SITE_CLI_HOME/session.json"; rm -rf "$SITE_CLI_HOME")`,
        "```",
        "",
        `Then close this issue. Filed by the daily drift check.${run}`,
      ].join("\n"),
    }];
  }
  return [];
}

/** This process's env without the job's secrets, for install.sh and the CLI. */
export function isolatedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || k === "SECRETS_JSON" || k === "GH_TOKEN" || k === "GITHUB_TOKEN" || k.startsWith("SESSION_") || k.startsWith("ACCOUNT_")) continue;
    out[k] = v;
  }
  return out;
}

const realExec: Exec = (cmd, opts = {}) => {
  const base = opts.isolated ? isolatedEnv(process.env) : process.env;
  // Output goes to files, not pipes: a Chrome the CLI started could keep a pipe open past the time limit.
  const io = mkdtempSync(join(tmpdir(), "drift-check-io-"));
  try {
    const p = Bun.spawnSync(cmd, {
      cwd: opts.cwd,
      env: { ...base, ...(opts.env ?? {}) },
      stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : "ignore",
      stdout: Bun.file(join(io, "out")),
      stderr: Bun.file(join(io, "err")),
      timeout: opts.timeoutMs,
    });
    const read = (name: string) => (existsSync(join(io, name)) ? readFileSync(join(io, name), "utf8") : "");
    // No exit code: its time limit killed it (a hang), or a signal did (a crash).
    const code = p.exitCode ?? (p.exitedDueToTimeout ? TIMED_OUT : KILLED);
    return { code, stdout: read("out"), stderr: read("err") };
  } finally {
    rmSync(io, { recursive: true, force: true });
  }
};

function lastLine(text: string): string {
  return text.trim().split("\n").filter(Boolean).pop()?.slice(0, 300) ?? "";
}

/** Installs and checks one skill. The session, if any, lives in a temp state dir removed afterwards. */
export function checkSkill(s: Skill, secrets: Record<string, string>, exec: Exec = realExec, env: Record<string, string | undefined> = process.env): Outcome {
  if (!s.dailyCheck) return { result: "off", detail: "skipped: dailyCheck is false in site.ts", drifts: [] };
  if (s.auth === "login" && !sessionText(secrets[secretName(s)])) {
    // Set but not session.json (a path, a truncated paste): never mistaken for a skill nobody set up yet.
    if (secrets[secretName(s)]?.trim()) return { result: "error", detail: `the secret ${secretName(s)} holds no session.json (raw JSON or base64)`, drifts: [], kind: "secret" };
    // Actions passes a secret that is not set as "": a variable that is not there is one drift-check.yml does not pass.
    if (env.GITHUB_ACTIONS === "true" && env[secretName(s)] === undefined) {
      return { result: "error", detail: `drift-check.yml does not pass the skill's session: add \`${secretLine(secretName(s))}\` (and \`${secretLine(accountName(s))}\`) to the check step's env`, drifts: [], kind: "secret" };
    }
    return { result: "no-session", detail: `skipped: no ${secretName(s)} secret`, drifts: [] };
  }
  // install.sh falls back to `gh release download` for a private repo: it gets the job's read-only token, the
  // check never does.
  const token = env.GH_TOKEN ?? env.GITHUB_TOKEN;
  const install = exec(["bash", join(s.dir, "install.sh")], { timeoutMs: 300_000, isolated: true, ...(token ? { env: { GH_TOKEN: token } } : {}) });
  if (install.code !== 0) return { result: "install", detail: lastLine(install.stderr) || "install.sh failed", drifts: [] };
  const state = mkdtempSync(join(tmpdir(), `check-${s.skill}-`));
  try {
    if (s.auth === "login") {
      writeFileSync(join(state, "session.json"), sessionText(secrets[secretName(s)])!, { mode: 0o600 });
    }
    const bin = join(s.dir, "bin", process.platform === "win32" ? `${s.skill}.exe` : s.skill);
    // No one can sign in on a runner: an expired session must end as kind "session", not open Chrome.
    // A CI login with several accounts names the one to check in ACCOUNT_<PLUGIN>_<SKILL>.
    const account = secrets[accountName(s)]?.trim();
    const r = exec([bin, "check", ...(account ? ["--account", account] : [])], { env: { SITE_CLI_HOME: state, SITE_CLI_NONINTERACTIVE: "1" }, timeoutMs: 300_000, isolated: true });
    return classify(r.code, r.stdout);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
}

/** A hanging GitHub API must not eat the job's time limit, which is set from each skill's check cap. */
const GH_TIMEOUT_MS = 60_000;

function ghFailed(what: string, r: { code: number; stderr: string }): Error {
  return new Error(r.code === TIMED_OUT ? `${what} timed out after ${GH_TIMEOUT_MS / 1000} s` : `${what} failed: ${lastLine(r.stderr)}`);
}

function ghIssues(exec: Exec, repo: string, title: string): Issue[] {
  const r = exec(["gh", "issue", "list", "--repo", repo, "--state", "all", "--limit", "50", "--search", `"${title}" in:title`, "--json", "number,title,state,closedAt,labels"], { timeoutMs: GH_TIMEOUT_MS });
  if (r.code !== 0) throw ghFailed("gh issue list", r);
  return (JSON.parse(r.stdout) as Issue[]).filter((i) => i.title === title);
}

/** Opens the planned issues that are not open yet; returns every issue number the run stands for. */
export function fileIssues(plans: IssuePlan[], repo: string, exec: Exec, dryRun: boolean, log: (s: string) => void): number[] {
  const numbers: number[] = [];
  for (const p of plans) {
    if (p.existing) {
      numbers.push(p.existing);
      log(`  already filed: #${p.existing} ${p.title}`);
      continue;
    }
    if (dryRun) {
      log(`  would open: ${p.title} [${p.labels.join(", ")}]`);
      continue;
    }
    const args = ["gh", "issue", "create", "--repo", repo, "--title", p.title, "--body-file", "-"];
    for (const l of p.labels) args.push("--label", l);
    const r = exec(args, { stdin: p.body, timeoutMs: GH_TIMEOUT_MS });
    if (r.code !== 0) throw ghFailed("gh issue create", r);
    const n = Number(/\/issues\/(\d+)/.exec(r.stdout)?.[1]);
    if (n) numbers.push(n);
    log(`  opened: ${r.stdout.trim()}`);
  }
  return numbers;
}

/** The --walls file, or null when it is missing or does not parse (a cache GitHub evicted, a run cancelled while writing it): a new row starts, and a bare 403 is not held back this run. */
function readWalls(file: string): Record<string, string> | null {
  try {
    const walls: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (walls && typeof walls === "object" && !Array.isArray(walls)) return walls as Record<string, string>;
  } catch {}
  return null;
}

export function main(argv: string[], exec: Exec = realExec, env: Record<string, string | undefined> = process.env): number {
  const root = flag(argv, "--root") ?? ".";
  const repo = flag(argv, "--repo") ?? env.GITHUB_REPOSITORY ?? "__REPO__";
  const runUrl = flag(argv, "--run-url");
  const wallsFile = flag(argv, "--walls");
  // A bare 403 is held back only when a walls file from earlier runs carries its row (lastingWall's `held`).
  const read = wallsFile ? readWalls(wallsFile) : null;
  const walls = read ?? {};
  const dryRun = argv.includes("--dry-run");
  const secrets: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if ((k.startsWith("SESSION_") || k.startsWith("ACCOUNT_")) && v) secrets[k] = v;

  const summary: string[] = ["| Skill | Version | Result | Detail | Issues |", "|---|---|---|---|---|"];
  const out = env.GITHUB_STEP_SUMMARY;
  // Each row as its skill finishes: a job cancelled at its time limit still shows the skills it got through.
  const write = (line: string) => out && writeFileSync(out, `${line}\n`, { flag: "a" });
  write(`## Daily drift check\n\n${summary.join("\n")}`);
  // A skill that could not be checked at all (no binary, a crash) or an issue that could not be filed turns
  // the run red, so the maintainer hears of it; Drift, a failing check and a session are the issues' to tell.
  let red = false;
  for (const s of discover(root)) {
    console.error(`${s.plugin}:${s.skill} ${s.version}`);
    let o: Outcome;
    try {
      o = checkSkill(s, secrets, exec, env);
    } catch (e) {
      // One skill's crash (a binary install.sh did not leave) must not stop the others.
      o = { result: "error", detail: `check could not run: ${(e as Error).message}`.slice(0, 300), drifts: [], kind: "crash" };
    }
    o = lastingWall(s, o, walls, Date.now(), read !== null);
    if (wallsFile && !dryRun) {
      mkdirSync(dirname(wallsFile), { recursive: true });
      writeFileSync(wallsFile, JSON.stringify(walls));
    }
    if (o.result === "install" || o.kind === "crash" || o.kind === "secret" || (o.unfiled ?? 0) > 0) red = true;
    console.error(`  ${o.result}: ${o.detail}`);
    // A login skill without its secret is a notice, not a failure: the run stays green.
    if (o.result === "no-session") console.log(`::notice title=${s.skill} not checked::${s.skill} is a login skill and the secret ${secretName(s)} is not set (README: Daily drift check).`);
    let issues: number[] = [];
    if (["drift", "error", "session"].includes(o.result)) {
      // A GitHub failure must not lose the run: log it, note it in the summary, go on.
      try {
        const titles = o.result === "drift" ? o.drifts.map((d) => d.fingerprint) : [o.result === "error" ? errorTitle(s, o.kind ?? "bug") : sessionTitle(s)];
        const found = titles.flatMap((t) => (dryRun ? [] : ghIssues(exec, repo, t)));
        const plans = planIssues(s, o, found.filter((i) => i.state === "OPEN"), runUrl, found.filter((i) => i.state === "CLOSED"), repo);
        issues = fileIssues(plans, repo, exec, dryRun, (l) => console.error(l));
      } catch (err) {
        console.error(`  issues not filed: ${(err as Error).message}`);
        o.detail += " (issue not filed: see the run log)";
        red = true;
      }
    }
    const row = `| ${s.skill} | ${s.version} | ${o.result} | ${o.detail.replaceAll("|", "\\|")} | ${issues.map((n) => `#${n}`).join(" ")} |`;
    summary.push(row);
    write(row);
  }
  console.error(summary.join("\n"));
  return red ? 1 : 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
