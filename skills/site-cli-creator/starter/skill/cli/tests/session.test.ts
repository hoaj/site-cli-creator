import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as session from "../src/runtime/session";
import { OAuthStore } from "../src/runtime/owner-auth";
import { loadSession, migrateStateDir, profileDir, saveSession, sessionFile, stateDir } from "../src/runtime/session";
import { writeStatus } from "../src/runtime/setup";
import { tempHome } from "./helpers";

let home: ReturnType<typeof tempHome>;
beforeEach(() => (home = tempHome()));
afterEach(() => home.cleanup());

const mode = (p: string) => statSync(p).mode & 0o777;

const clis = (h: string) => join(h, ".site-cli-creator", "clis");

test("state dir is ~/.site-cli-creator/clis/<plugin>-<skill>/ unless SITE_CLI_HOME is set (#243)", () => {
  expect(session.newStateDir({ plugin: "yousee", skill: "mit" }, {})).toBe(join(clis(homedir()), "yousee-mit"));
  expect(stateDir({ plugin: "yousee", skill: "mit" }, {}, "/h")).toBe(join(clis("/h"), "yousee-mit"));
  expect(stateDir({ plugin: "yousee", skill: "mit" }, { SITE_CLI_HOME: "/tmp/x" })).toBe("/tmp/x");
});

test("a skill named after its plugin keeps its state in ~/.site-cli-creator/clis/<plugin>/, not <plugin>-<plugin>/ (#44, #243)", () => {
  expect(session.newStateDir({ plugin: "logbuy", skill: "logbuy" }, {})).toBe(join(clis(homedir()), "logbuy"));
  expect(stateDir({ plugin: "logbuy", skill: "logbuy" }, {}, "/h")).toBe(join(clis("/h"), "logbuy"));
  expect(stateDir({ plugin: "logbuy", skill: "logbuy" }, { SITE_CLI_HOME: "/tmp/x" })).toBe("/tmp/x");
});

test("the legacy state dirs: ~/.<plugin>[-<skill>]/ first, then the pre-0.2.1 ~/.<plugin>-<plugin>/ (#243)", () => {
  expect(session.legacyStateDirs({ plugin: "logbuy", skill: "logbuy" }, {}, "/h")).toEqual([join("/h", ".logbuy"), join("/h", ".logbuy-logbuy")]);
  expect(session.legacyStateDirs({ plugin: "yousee", skill: "mit" }, {}, "/h")).toEqual([join("/h", ".yousee-mit")]);
  expect(session.legacyStateDirs({ plugin: "logbuy", skill: "logbuy" }, { SITE_CLI_HOME: "/tmp/x" }, "/h")).toEqual([]);
});

describe("moving a legacy state dir to ~/.site-cli-creator/clis/ on the first run (#44, #243)", () => {
  const names = { plugin: "logbuy", skill: "logbuy" };
  const current = () => join(home.dir, ".logbuy");
  const pre021 = () => join(home.dir, ".logbuy-logbuy");
  const newDir = () => join(clis(home.dir), "logbuy");
  const plant = (dir: string, customerId = "C") => {
    mkdirSync(profileDir(dir), { recursive: true, mode: 0o700 });
    writeFileSync(join(profileDir(dir), "Cookies"), "chrome");
    saveSession(dir, { headers: { authorization: "Bearer t" }, ids: { customerId } });
  };

  for (const [where, oldDir] of [["today's ~/.<plugin>/", current], ["the pre-0.2.1 ~/.<plugin>-<plugin>/", pre021]] as const) {
    test(`moves ${where} once, so the user stays signed in`, () => {
      plant(oldDir());
      const before = readFileSync(sessionFile(oldDir()), "utf8");
      expect(migrateStateDir(names, {}, home.dir)).toEqual({ moved: true, from: oldDir(), to: newDir(), leftAlone: [] });
      expect(existsSync(oldDir())).toBe(false);
      expect(readFileSync(sessionFile(newDir()), "utf8")).toBe(before);
      expect(readFileSync(join(profileDir(newDir()), "Cookies"), "utf8")).toBe("chrome");
      expect(loadSession(stateDir(names, {}, home.dir))?.ids).toEqual({ customerId: "C" });
      // A second run has nothing to move.
      expect(migrateStateDir(names, {}, home.dir)).toEqual({ moved: false, leftAlone: [] });
    });
  }

  test("moves ~/.<plugin>-<skill>/ for a skill not named after its plugin", () => {
    const old = join(home.dir, ".yousee-mit");
    saveSession(old, { headers: {}, ids: { customerId: "C" } });
    const to = join(clis(home.dir), "yousee-mit");
    expect(migrateStateDir({ plugin: "yousee", skill: "mit" }, {}, home.dir)).toEqual({ moved: true, from: old, to, leftAlone: [] });
    expect(loadSession(to)?.ids).toEqual({ customerId: "C" });
  });

  test("a profile/ alone marks a state dir too", () => {
    mkdirSync(profileDir(current()), { recursive: true });
    expect(migrateStateDir(names, {}, home.dir)).toMatchObject({ moved: true, from: current() });
    expect(existsSync(profileDir(newDir()))).toBe(true);
  });

  test("any file the Starter writes marks a state dir: a server's oauth.json or session-status.json alone, a renew.lock (#243)", () => {
    // A deployed server (HOME=/data) with auth "none", or whose Session was deleted at /setup, holds only its OAuth
    // clients: left behind, every connector would have to sign in again.
    const writers: Array<[string, (dir: string) => void]> = [
      ["oauth.json", (dir) => void new OAuthStore(dir)],
      ["session-status.json", (dir) => writeStatus(dir, { state: "expired", uploadedAt: "2026-12-01T00:00:00.000Z" })],
      ["renew.lock", (dir) => (mkdirSync(dir, { recursive: true }), writeFileSync(join(dir, "renew.lock"), "x"))],
    ];
    for (const [file, write] of writers) {
      write(current());
      expect(migrateStateDir(names, {}, home.dir), file).toEqual({ moved: true, from: current(), to: newDir(), leftAlone: [] });
      expect(existsSync(join(newDir(), file))).toBe(true);
      rmSync(join(home.dir, ".site-cli-creator"), { recursive: true });
    }
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable ~/.<plugin>/ (another program's) is not a state dir: looking at it never throws (#243)", () => {
    mkdirSync(current());
    chmodSync(current(), 0o000);
    try {
      expect(session.stateDirMove(names, {}, home.dir)).toEqual({ from: null, leftAlone: [current()] });
      expect(migrateStateDir(names, {}, home.dir)).toEqual({ moved: false, leftAlone: [current()] });
      expect(stateDir(names, {}, home.dir)).toBe(newDir());
    } finally {
      chmodSync(current(), 0o700);
    }
  });

  test("a move that fails: the old dir stays in use and no new dir is made, so the next run tries again (#243)", () => {
    // EXDEV: ~/.site-cli-creator is a symlink to another volume; EPERM: Windows while Chrome holds the profile.
    plant(current());
    const rename = spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
    });
    try {
      expect(() => migrateStateDir(names, {}, home.dir)).toThrow("cross-device");
    } finally {
      rename.mockRestore();
    }
    expect(stateDir(names, {}, home.dir)).toBe(current());
    expect(loadSession(stateDir(names, {}, home.dir))?.ids).toEqual({ customerId: "C" });
    expect(existsSync(newDir())).toBe(false);
    expect(migrateStateDir(names, {}, home.dir)).toEqual({ moved: true, from: current(), to: newDir(), leftAlone: [] });
    expect(stateDir(names, {}, home.dir)).toBe(newDir());
  });

  test("another run moved the dir first (both started at once): no error, and the new dir is used (#243)", () => {
    plant(current());
    const real = fs.renameSync;
    const rename = spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
      real(from, to); // the other run wins
      throw Object.assign(new Error("no such file or directory"), { code: "ENOENT" });
    });
    try {
      expect(migrateStateDir(names, {}, home.dir)).toEqual({ moved: false, leftAlone: [] });
    } finally {
      rename.mockRestore();
    }
    expect(stateDir(names, {}, home.dir)).toBe(newDir());
    expect(loadSession(newDir())?.ids).toEqual({ customerId: "C" });
  });

  test("both legacy dirs: the newer one moves and the pre-0.2.1 one is left alone", () => {
    plant(current(), "NOW");
    plant(pre021(), "OLD");
    expect(migrateStateDir(names, {}, home.dir)).toEqual({ moved: true, from: current(), to: newDir(), leftAlone: [pre021()] });
    expect(loadSession(newDir())?.ids).toEqual({ customerId: "NOW" });
    expect(loadSession(pre021())?.ids).toEqual({ customerId: "OLD" });
  });

  test("a ~/.<plugin>/ without session.json or profile/ is another program's: it stays, and the next one may move", () => {
    // A plugin named like a common tool ("docker", "local") must never move that tool's folder.
    mkdirSync(join(current(), "bin"), { recursive: true });
    writeFileSync(join(current(), "config.json"), "{}");
    expect(migrateStateDir(names, {}, home.dir)).toEqual({ moved: false, leftAlone: [current()] });
    expect(readFileSync(join(current(), "config.json"), "utf8")).toBe("{}");
    expect(existsSync(newDir())).toBe(false);
    expect(existsSync(join(home.dir, ".site-cli-creator"))).toBe(false);
    plant(pre021());
    expect(migrateStateDir(names, {}, home.dir)).toEqual({ moved: true, from: pre021(), to: newDir(), leftAlone: [current()] });
    expect(existsSync(join(current(), "config.json"))).toBe(true);
  });

  test.skipIf(process.platform === "win32")("a symlinked ~/.<plugin>/ stays where it is: a moved relative link would point nowhere", () => {
    plant(join(home.dir, "dotfiles", "logbuy"));
    symlinkSync(join("dotfiles", "logbuy"), current());
    expect(migrateStateDir(names, {}, home.dir)).toEqual({ moved: false, leftAlone: [current()] });
    expect(lstatSync(current()).isSymbolicLink()).toBe(true);
    expect(loadSession(current())?.ids).toEqual({ customerId: "C" });
    expect(existsSync(join(home.dir, ".site-cli-creator"))).toBe(false);
    saveSession(newDir(), { headers: {}, ids: {} }); // the CLI goes on with the new dir
    expect(loadSession(newDir())).not.toBeNull();
  });

  test("a file named like a legacy dir is not a dir: not moved, not named", () => {
    writeFileSync(current(), "a dotfile");
    expect(migrateStateDir(names, {}, home.dir)).toEqual({ moved: false, leftAlone: [] });
    expect(readFileSync(current(), "utf8")).toBe("a dotfile");
  });

  test.skipIf(process.platform === "win32")("keeps the dir 0700 and session.json 0600, and creates its parents 0700", () => {
    plant(current());
    chmodSync(current(), 0o755);
    migrateStateDir(names, {}, home.dir);
    expect(mode(newDir())).toBe(0o700);
    expect(mode(sessionFile(newDir()))).toBe(0o600);
    expect(mode(clis(home.dir))).toBe(0o700);
    expect(mode(join(home.dir, ".site-cli-creator"))).toBe(0o700);
  });

  test("the new dir exists: it is used and every legacy dir is left alone", () => {
    plant(current());
    plant(pre021());
    const oldSession = readFileSync(sessionFile(current()), "utf8");
    saveSession(newDir(), { headers: {}, ids: { customerId: "NEW" } });
    const newSession = readFileSync(sessionFile(newDir()), "utf8");
    expect(migrateStateDir(names, {}, home.dir)).toEqual({ moved: false, leftAlone: [current(), pre021()] });
    expect(readFileSync(sessionFile(current()), "utf8")).toBe(oldSession);
    expect(readFileSync(join(profileDir(current()), "Cookies"), "utf8")).toBe("chrome");
    expect(existsSync(sessionFile(pre021()))).toBe(true);
    expect(readFileSync(sessionFile(newDir()), "utf8")).toBe(newSession);
    expect(existsSync(join(newDir(), "profile"))).toBe(false);
  });

  test("nothing to move: no dir is created", () => {
    expect(migrateStateDir(names, {}, home.dir)).toEqual({ moved: false, leftAlone: [] });
    expect(existsSync(join(home.dir, ".site-cli-creator"))).toBe(false);
    expect(existsSync(current())).toBe(false);
    expect(existsSync(pre021())).toBe(false);
  });

  test("SITE_CLI_HOME: nothing moves", () => {
    plant(current());
    plant(pre021());
    expect(migrateStateDir(names, { SITE_CLI_HOME: join(home.dir, "x") }, home.dir)).toEqual({ moved: false, leftAlone: [] });
    expect(existsSync(sessionFile(current()))).toBe(true);
    expect(existsSync(sessionFile(pre021()))).toBe(true);
    expect(existsSync(join(home.dir, ".site-cli-creator"))).toBe(false);
    expect(existsSync(join(home.dir, "x"))).toBe(false);
  });
});

test.skipIf(process.platform === "win32")("a fresh state dir is 0700, and so are the ~/.site-cli-creator/clis/ it creates (#243)", () => {
  saveSession(stateDir({ plugin: "yousee", skill: "mit" }, {}, home.dir), { headers: {}, ids: {} });
  expect(mode(join(clis(home.dir), "yousee-mit"))).toBe(0o700);
  expect(mode(clis(home.dir))).toBe(0o700);
  expect(mode(join(home.dir, ".site-cli-creator"))).toBe(0o700);
});

test.skipIf(process.platform === "win32")("session.json is 0600 inside a 0700 dir, even if the dir existed looser", () => {
  const dir = join(home.dir, "state");
  mkdirSync(dir, { mode: 0o755 });
  saveSession(dir, { headers: { authorization: "Bearer t" }, ids: { customerId: "C" } });
  expect(mode(dir)).toBe(0o700);
  expect(mode(sessionFile(dir))).toBe(0o600);
  saveSession(dir, { headers: {}, ids: {} });
  expect(mode(sessionFile(dir))).toBe(0o600);
});

test("round trip keeps headers, ids, accounts and adds savedAt", () => {
  saveSession(home.dir, { headers: { cookie: "a=b" }, ids: { x: "1" }, accounts: [{ id: "A" }] });
  const s = loadSession(home.dir)!;
  expect(s.headers).toEqual({ cookie: "a=b" });
  expect(s.ids).toEqual({ x: "1" });
  expect(s.accounts).toEqual([{ id: "A" }]);
  expect(Number.isNaN(Date.parse(s.savedAt))).toBe(false);
});

test("missing or corrupt session.json reads as no session", () => {
  expect(loadSession(home.dir)).toBeNull();
  writeFileSync(sessionFile(home.dir), "{not json");
  expect(loadSession(home.dir)).toBeNull();
  writeFileSync(sessionFile(home.dir), JSON.stringify({ headers: "x" }));
  expect(loadSession(home.dir)).toBeNull();
});
