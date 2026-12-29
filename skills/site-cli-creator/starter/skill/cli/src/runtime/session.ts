// State lives in ~/.site-cli-creator/clis/<plugin>/ for a skill named after its plugin, else
// ~/.site-cli-creator/clis/<plugin>-<skill>/ (0700, as are the parents it creates): session.json (0600)
// and, for login skills, profile/ (the tool-owned Chrome user-data dir); in remote mode also oauth.json
// and session-status.json (STATE_FILES lists them all).
// renew.lock exists only while a run renews the session (login.refresh).
// SITE_CLI_HOME overrides the dir (tests, and the Deploy skill's separate sign-in for a server).
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Account } from "./envelope";
import type { Env, Site } from "./site";

export type Session = {
  headers: Record<string, string>;
  ids: Record<string, string>;
  /** Account ids only: labels come from the site and are never saved. */
  accounts?: Pick<Account, "id">[];
  /**
   * The Chrome profile `login --from-profile` signed in from (an absolute path, no cookie). The
   * silent refresh and `check --writes` seed their Chrome from it again, since the CLI's own
   * profile/ holds no sign-in then.
   */
  fromProfile?: string;
  /** What login.refresh.keep kept (a refresh token): renew trades it for a new session. Never logged. */
  refresh?: Record<string, string>;
  /** auth "none": the bootstrapStamp() of the bootstrap that fetched it. Another one's session is not reused. */
  bootstrapStamp?: string;
  savedAt: string;
};

/**
 * The plugin version and bootstrap's own code, hashed: a session.json saved under another stamp (or none) is not reused,
 * so a bootstrap that a release or a dev edit changed runs again on the next run, without anyone deleting session.json.
 */
export function bootstrapStamp(site: Pick<Site, "version" | "bootstrap">): string {
  return `${site.version} ${createHash("sha256").update(String(site.bootstrap)).digest("hex").slice(0, 16)}`;
}

/**
 * What the Setup page accepts as a Session: the shape `login` writes. Unknown keys are stripped
 * (`fromProfile` is a path on the Owner's computer, meaningless on a server).
 */
export const sessionUploadSchema = z.object({
  headers: z.record(z.string(), z.string()),
  ids: z.record(z.string(), z.string()),
  accounts: z.array(z.object({ id: z.string() })).optional(),
  refresh: z.record(z.string(), z.string()).optional(),
  savedAt: z.string().optional(),
});

type Names = { plugin: string; skill: string };

/** `<plugin>` for a skill named after its plugin, else `<plugin>-<skill>`. */
const dirName = (site: Names) => (site.skill === site.plugin ? site.plugin : `${site.plugin}-${site.skill}`);

/** SPEC §7: `~/.site-cli-creator/clis/<plugin>/` when the skill is named after its plugin, else `.../<plugin>-<skill>/`. */
export function newStateDir(site: Names, env: Env = process.env, home: string = homedir()): string {
  if (env.SITE_CLI_HOME) return env.SITE_CLI_HOME;
  return join(home, ".site-cli-creator", "clis", dirName(site));
}

/**
 * The state dir in use: newStateDir(), except while a legacy dir migrateStateDir() would move is still
 * there (its move failed: run() tries it first). Then that one, so the user stays signed in, no new
 * dir is made, and the next run tries the move again.
 */
export function stateDir(site: Names, env: Env = process.env, home: string = homedir()): string {
  return stateDirMove(site, env, home).from ?? newStateDir(site, env, home);
}

/**
 * Where older builds kept this skill's state, the most recent first: `~/.<plugin>/` or
 * `~/.<plugin>-<skill>/` (before generator 0.37.0), then `~/.<plugin>-<plugin>/` for a skill named
 * after its plugin (before 0.2.1). None with SITE_CLI_HOME.
 */
export function legacyStateDirs(site: Names, env: Env = process.env, home: string = homedir()): string[] {
  if (env.SITE_CLI_HOME) return [];
  const dirs = [join(home, `.${dirName(site)}`)];
  if (site.skill === site.plugin) dirs.push(join(home, `.${site.plugin}-${site.skill}`));
  return dirs;
}

/** Every file and dir (a trailing /) the Starter writes in a state dir: one of them marks a legacy dir as a state dir. */
export const STATE_FILES = ["session.json", "session-status.json", "oauth.json", "renew.lock", "profile/"] as const;

/** A path that can't be looked at (EACCES, ...) is no dir: looking never throws. */
const isDir = (path: string) => {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
};

/**
 * A dir of its own (not a symlink, which a rename would move as a link: a relative one would then
 * point nowhere) holding one of STATE_FILES, so a plugin named "docker" never takes ~/.docker. One
 * that can't be read is not.
 */
const looksLikeStateDir = (dir: string) => {
  try {
    return !lstatSync(dir).isSymbolicLink() && STATE_FILES.some((f) => (f.endsWith("/") ? isDir(join(dir, f)) : existsSync(join(dir, f))));
  } catch {
    return false;
  }
};

/**
 * What migrateStateDir() does: `from` is the legacy dir it moves (the first that is a dir and looks
 * like a state dir, only while newStateDir() doesn't exist), `leftAlone` every other legacy dir there
 * (`doctor` names them).
 */
export function stateDirMove(site: Names, env: Env = process.env, home: string = homedir()): { from: string | null; leftAlone: string[] } {
  const found = legacyStateDirs(site, env, home).filter(isDir);
  const from = existsSync(newStateDir(site, env, home)) ? null : (found.find(looksLikeStateDir) ?? null);
  return { from, leftAlone: found.filter((d) => d !== from) };
}

export type Migration = { moved: false; leftAlone: string[] } | { moved: true; from: string; to: string; leftAlone: string[] };

/**
 * Moves a legacy state dir to newStateDir() once, so the user stays signed in: only when the new dir
 * doesn't exist yet, and only a dir that looks like a state dir (stateDirMove()). Never merges or
 * deletes: every other legacy dir is left alone. Throws when the move fails (stateDir() then goes on
 * with the legacy dir), except when another run moved it first.
 */
export function migrateStateDir(site: Names, env: Env = process.env, home: string = homedir()): Migration {
  const { from, leftAlone } = stateDirMove(site, env, home);
  if (!from) return { moved: false, leftAlone };
  const to = newStateDir(site, env, home);
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  try {
    renameSync(from, to);
  } catch (e) {
    // Two runs started at once and the other one moved it: nothing to do.
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT" && !existsSync(from) && existsSync(to)) return { moved: false, leftAlone };
    throw e;
  }
  chmodSync(to, 0o700);
  if (existsSync(sessionFile(to))) chmodSync(sessionFile(to), 0o600);
  return { moved: true, from, to, leftAlone };
}

export function ensureStateDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

export const sessionFile = (dir: string) => join(dir, "session.json");
export const profileDir = (dir: string) => join(dir, "profile");
/** The CLI's own Chrome profile, created (0700) with the state dir around it. */
export const ensureProfileDir = (site: Names, env: Env = process.env) => ensureStateDir(profileDir(ensureStateDir(stateDir(site, env))));

export function loadSession(dir: string): Session | null {
  const file = sessionFile(dir);
  if (!existsSync(file)) return null;
  try {
    const s = JSON.parse(readFileSync(file, "utf8"));
    if (!s || typeof s !== "object" || typeof s.headers !== "object" || typeof s.ids !== "object") return null;
    return s as Session;
  } catch {
    return null;
  }
}

export function saveSession(dir: string, session: Omit<Session, "savedAt"> & { savedAt?: string }): Session {
  ensureStateDir(dir);
  const full: Session = { ...session, savedAt: session.savedAt ?? new Date().toISOString() };
  writePrivateJson(sessionFile(dir), full);
  return full;
}

/** A JSON file written atomically (a unique tmp file, then rename) with mode 0600. */
export function writePrivateJson(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

const RENEW_POLL_MS = 100;
/** 15 s of polls: how long a run waits for another run's renewal. Counted in polls, not wall time. */
const RENEW_WAIT_POLLS = 150;
/** A renew.lock untouched for this long was left by a run that died: a live holder touches it every 10 s. */
const RENEW_STALE_MS = 60_000;
const RENEW_HEARTBEAT_MS = 10_000;

/**
 * Runs `fn` holding `<dir>/renew.lock`, so one run at a time renews: a rotating refresh token works
 * once, and two runs sending it at once can revoke its whole family.
 * - The lock is created exclusively and holds this run's own random token. It is removed only
 *   while it still holds that token, so a run never removes another run's lock.
 * - Another run's lock is waited for (150 polls of 100 ms), then this answers "busy".
 * - A lock older than 60 s is taken over by renaming it away first: only one run's rename succeeds.
 */
export async function withRenewLock<T>(dir: string, fn: () => Promise<T>, sleep: (ms: number) => Promise<void>, now: () => number = Date.now): Promise<T | "busy"> {
  ensureStateDir(dir);
  const file = join(dir, "renew.lock");
  const mine = randomBytes(8).toString("hex");
  for (let polls = 0; ; polls++) {
    try {
      const fd = openSync(file, "wx", 0o600);
      writeFileSync(fd, mine);
      closeSync(fd);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") throw e;
      try {
        const seen = statSync(file);
        if (now() - seen.mtimeMs > RENEW_STALE_MS) {
          const away = `${file}.${mine}.stale`;
          renameSync(file, away); // throws for every run but one
          // Between the stat and the rename another run may have taken it over and made a fresh lock
          // (another file): then that one moved, and it goes back (link fails when a third run already
          // holds the path). Rare races left: a put-back lock whose holder has just finished stays
          // until it goes stale (the cost: Chrome sign-ins meanwhile, never a token sent twice).
          if (statSync(away).ino !== seen.ino) {
            try {
              linkSync(away, file);
            } catch {
              // the path is held again: that run's lock stands
            }
          }
          rmSync(away, { force: true });
          continue;
        }
      } catch {
        continue; // released or taken over meanwhile: try again
      }
      if (polls >= RENEW_WAIT_POLLS) return "busy";
      await sleep(RENEW_POLL_MS);
    }
  }
  // While held, the lock is touched every 10 s, so a slow renewal (retries, a slow endpoint) never
  // looks stale to another run.
  const heartbeat = setInterval(() => {
    try {
      if (readFileSync(file, "utf8") === mine) utimesSync(file, new Date(), new Date());
    } catch {
      // gone: nothing to keep alive
    }
  }, RENEW_HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    try {
      if (readFileSync(file, "utf8") === mine) rmSync(file, { force: true });
    } catch {
      // already gone
    }
  }
}
